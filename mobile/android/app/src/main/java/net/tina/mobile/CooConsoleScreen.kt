package net.tina.mobile

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.view.View
import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import java.util.function.Consumer

data class ConsoleRowItem(
    val key: String,
    val ordinal: Int,
    val source: String,
    val kind: String,
    val time: String,
    val text: String,
    val state: String,
    val rawJson: String,
)

/**
 * 2026 Flat & Abstract Cortico Console Surface.
 * Faithfully mirrors Cortico WebUI's `live/timeline.js` (gutter glyphs, #ordinal, badges, collapsible monospace raw blocks)
 * plus a one-tap "控制台原文 (Raw JSONL/Terminal Stream)" mode. Oldest at top, newest at bottom.
 */
class CooConsoleScreen private constructor(
    private val activity: Activity,
    private val onLoadMore: Runnable,
    private val onSendCommand: Consumer<String>,
) {
    private var rows by mutableStateOf<List<ConsoleRowItem>>(emptyList())
    private var hasMore by mutableStateOf(false)
    private var connectionLabel by mutableStateOf("LIVE · Coo Console")
    private var scrollTick by mutableIntStateOf(0)

    val view: View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                ConsoleSurface(
                    rows = rows,
                    hasMore = hasMore,
                    connectionLabel = connectionLabel,
                    scrollTick = scrollTick,
                    onLoadMore = { onLoadMore.run() },
                    onSend = { cmd -> onSendCommand.accept(cmd) },
                    onCopy = { label, content ->
                        val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText(label, content))
                        Toast.makeText(activity, "已复制控制台原文", Toast.LENGTH_SHORT).show()
                    },
                )
            }
        }
    }

    fun submit(items: List<ConsoleRowItem>, more: Boolean, statusText: String, forceBottom: Boolean) {
        rows = items
        hasMore = more
        if (statusText.isNotBlank()) connectionLabel = statusText
        if (forceBottom) scrollTick++
    }

    companion object {
        @JvmStatic
        fun create(
            activity: Activity,
            onLoadMore: Runnable,
            onSendCommand: Consumer<String>,
        ): CooConsoleScreen = CooConsoleScreen(activity, onLoadMore, onSendCommand)
    }
}

@Composable
private fun ConsoleSurface(
    rows: List<ConsoleRowItem>,
    hasMore: Boolean,
    connectionLabel: String,
    scrollTick: Int,
    onLoadMore: () -> Unit,
    onSend: (String) -> Unit,
    onCopy: (String, String) -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var rawMode by remember { mutableStateOf(false) } // false = Cortico Console Timeline, true = 控制台纯原文流
    var filter by remember { mutableStateOf("all") }   // all, chat, world, tool
    var inputText by remember { mutableStateOf("") }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()

    val filtered = remember(rows, filter) {
        when (filter) {
            "chat" -> rows.filter { it.kind == "user" || it.kind == "assistant" || it.kind.contains("message") }
            "world" -> rows.filter { !it.kind.contains("message") && it.kind != "user" && it.kind != "assistant" }
            else -> rows
        }
    }

    LaunchedEffect(scrollTick, filtered.size) {
        if (filtered.isNotEmpty()) {
            listState.scrollToItem(filtered.size - 1)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(scheme.background)
            .padding(horizontal = 14.dp),
    ) {
        // 1. Sleek 2026 Console Status & Mode Bar (mirrors Cortico WebUI live header)
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = scheme.surfaceContainerLow,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 4.dp, bottom = 8.dp)
                .border(1.dp, scheme.outlineVariant.copy(alpha = 0.45f), RoundedCornerShape(20.dp)),
        ) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 11.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(scheme.primary),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = "CORTICO CONSOLE",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 1.2.sp,
                        color = scheme.primary,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = "·  #${rows.size} frames  ·  $connectionLabel",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                }

                Spacer(Modifier.height(9.dp))

                // Mode & Filter Pills
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    ConsolePill(
                        label = "▦ 控制台时间线",
                        selected = !rawMode,
                        onClick = { rawMode = false },
                    )
                    ConsolePill(
                        label = ">_ 控制台原文 (Raw)",
                        selected = rawMode,
                        onClick = { rawMode = true },
                    )
                    Box(
                        Modifier
                            .width(1.dp)
                            .height(16.dp)
                            .background(scheme.outlineVariant.copy(alpha = 0.5f)),
                    )
                    ConsolePill(
                        label = "全部 (${rows.size})",
                        selected = filter == "all",
                        onClick = { filter = "all" },
                    )
                    ConsolePill(
                        label = "对话帧",
                        selected = filter == "chat",
                        onClick = { filter = "chat" },
                    )
                    ConsolePill(
                        label = "World 与系统帧",
                        selected = filter == "world",
                        onClick = { filter = "world" },
                    )
                    if (filtered.isNotEmpty()) {
                        ConsolePill(
                            label = "↓ 贴底",
                            selected = false,
                            onClick = {
                                scope.launch { listState.animateScrollToItem(filtered.size - 1) }
                            },
                        )
                    }
                }
            }
        }

        // 2. Main Console Timeline / Raw Stream (Oldest at top, newest at bottom)
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            contentPadding = PaddingValues(vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (hasMore) {
                item(key = "load_more") {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Surface(
                            onClick = onLoadMore,
                            shape = RoundedCornerShape(999.dp),
                            color = scheme.surfaceContainer,
                            modifier = Modifier.border(1.dp, scheme.outlineVariant.copy(alpha = 0.4f), RoundedCornerShape(999.dp)),
                        ) {
                            Text(
                                text = "↑ 加载更早的控制台记录",
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                color = scheme.primary,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 7.dp),
                            )
                        }
                    }
                }
            }

            if (filtered.isEmpty()) {
                item(key = "empty") {
                    Surface(
                        shape = RoundedCornerShape(22.dp),
                        color = scheme.surfaceContainerLow,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 24.dp)
                            .border(1.dp, scheme.outlineVariant.copy(alpha = 0.4f), RoundedCornerShape(22.dp)),
                    ) {
                        Column(
                            modifier = Modifier.padding(24.dp),
                            horizontalAlignment = Alignment.Start,
                        ) {
                            Text(
                                text = "CORTICO // LIVE STREAM",
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                                letterSpacing = 1.4.sp,
                                color = scheme.primary,
                            )
                            Spacer(Modifier.height(10.dp))
                            Text(
                                text = "等待控制台事件流接入",
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = scheme.onSurface,
                            )
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = "连接主线后，Coo 的原始会话帧、World 外部事件、工具调用与回执会按上旧下新顺序实时呈现在此。",
                                fontSize = 13.sp,
                                lineHeight = 19.sp,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            } else {
                itemsIndexed(filtered, key = { _, item -> item.key }) { _, item ->
                    if (rawMode) {
                        RawConsoleFrame(item = item, onCopy = onCopy)
                    } else {
                        CorticoTimelineCard(item = item, onCopy = onCopy)
                    }
                }
            }
        }

        // 3. Bottom Console Direct Input Bar (Flat 2026 Capsule)
        Surface(
            shape = RoundedCornerShape(24.dp),
            color = scheme.surfaceContainerLow,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 6.dp, bottom = 8.dp)
                .border(1.dp, scheme.outlineVariant.copy(alpha = 0.55f), RoundedCornerShape(24.dp)),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(scheme.primaryContainer),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = ">_",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        color = scheme.onPrimaryContainer,
                    )
                }
                Spacer(Modifier.width(10.dp))
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 36.dp, max = 100.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (inputText.isEmpty()) {
                        Text(
                            text = "向控制台直接输入原文或指令…",
                            fontSize = 14.sp,
                            color = scheme.onSurfaceVariant.copy(alpha = 0.7f),
                        )
                    }
                    BasicTextField(
                        value = inputText,
                        onValueChange = { inputText = it },
                        textStyle = TextStyle(
                            color = scheme.onSurface,
                            fontSize = 14.sp,
                            fontFamily = FontFamily.Monospace,
                        ),
                        cursorBrush = SolidColor(scheme.primary),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Spacer(Modifier.width(8.dp))
                Surface(
                    onClick = {
                        val trimmed = inputText.trim()
                        if (trimmed.isNotEmpty()) {
                            onSend(trimmed)
                            inputText = ""
                        }
                    },
                    shape = RoundedCornerShape(999.dp),
                    color = scheme.primary,
                ) {
                    Text(
                        text = "发送 ↑",
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = scheme.onPrimary,
                        modifier = Modifier.padding(horizontal = 15.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun ConsolePill(label: String, selected: Boolean, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(999.dp),
        color = if (selected) scheme.primaryContainer else scheme.surfaceContainerHigh.copy(alpha = 0.65f),
    ) {
        Text(
            text = label,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            color = if (selected) scheme.onPrimaryContainer else scheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
        )
    }
}

/**
 * Pure Raw Console Stream frame (`控制台原文`):
 * Displays the exact raw text and raw JSON record in monospace, with one-tap copy.
 */
@Composable
private fun RawConsoleFrame(item: ConsoleRowItem, onCopy: (String, String) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    var showFullJson by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = scheme.surfaceContainerLowest,
        modifier = Modifier
            .fillMaxWidth()
            .border(1.dp, scheme.outlineVariant.copy(alpha = 0.45f), RoundedCornerShape(14.dp))
            .clickable { showFullJson = !showFullJson },
    ) {
        SelectionContainer {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "#${item.ordinal}  ${item.time}  [${item.source} / ${item.kind}]",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        color = scheme.primary,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = if (showFullJson) "收起 JSON ▴" else "JSON 原文 ▾",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.sp,
                        color = scheme.onSurfaceVariant,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable { showFullJson = !showFullJson }
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                    Text(
                        text = "复制",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.sp,
                        color = scheme.primary,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable { onCopy("Console #${item.ordinal}", if (showFullJson) item.rawJson else item.text) }
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    text = item.text.ifBlank { item.rawJson },
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    color = scheme.onSurface,
                )
                AnimatedVisibility(
                    visible = showFullJson,
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    Column {
                        Spacer(Modifier.height(8.dp))
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(scheme.surfaceContainerHigh.copy(alpha = 0.6f))
                                .padding(10.dp),
                        ) {
                            Text(
                                text = item.rawJson,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                                lineHeight = 16.sp,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Cortico Console Timeline Card (`cortico/src/web/client/features/live/timeline.js` exact aesthetic):
 * - Left gutter glyph (`>_` for World/User event, `◈` for Assistant/Monolog, `⚙` for Tool/State)
 * - Header row: `#ordinal` + badge (`USER` / `ASSISTANT` / `EXTERNAL_EVENT_FRAME` / `WORLD`) + source + timestamp + tok estimate
 * - Body: Verbatim original text + collapsible raw JSON frame (`foldedPre`).
 */
@Composable
private fun CorticoTimelineCard(item: ConsoleRowItem, onCopy: (String, String) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val isUserOrWorld = item.kind == "user" || item.kind.contains("user") || item.kind.contains("message") && item.source != "Coo"
    val isAssistant = item.kind == "assistant" || item.kind.contains("assistant")
    val glyph = when {
        isAssistant -> "◈"
        isUserOrWorld -> ">_"
        else -> "⌁"
    }
    val badgeText = when {
        isAssistant -> "ASSISTANT"
        item.kind == "user" || item.kind == "user_message" -> "USER"
        item.kind.contains("coo_mobile") -> "EVENT_FRAME · ${item.kind.uppercase()}"
        else -> "${item.source.uppercase()} · ${item.kind.uppercase()}"
    }
    var rawExpanded by remember { mutableStateOf(false) }
    val estTokens = remember(item.text) { kotlin.math.max(1, (item.text.length * 0.65).toInt()) }

    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
    ) {
        // Left Gutter Glyph (Cortico timeline `.gutter`)
        Box(
            modifier = Modifier
                .padding(top = 2.dp)
                .size(30.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(
                    when {
                        isAssistant -> scheme.primaryContainer
                        isUserOrWorld -> scheme.secondaryContainer
                        else -> scheme.surfaceContainerHigh
                    },
                ),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = glyph,
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                color = when {
                    isAssistant -> scheme.onPrimaryContainer
                    isUserOrWorld -> scheme.onSecondaryContainer
                    else -> scheme.primary
                },
            )
        }

        Spacer(Modifier.width(10.dp))

        // Main Timeline Card (`.tcard` / `.evframe` / `.monolog`)
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = if (isAssistant) scheme.surfaceContainerLow else scheme.surfaceContainerLowest,
            modifier = Modifier
                .weight(1f)
                .border(
                    width = 1.dp,
                    color = if (isAssistant) scheme.primary.copy(alpha = 0.28f) else scheme.outlineVariant.copy(alpha = 0.45f),
                    shape = RoundedCornerShape(16.dp),
                ),
        ) {
            Column(Modifier.padding(horizontal = 13.dp, vertical = 10.dp)) {
                // `.ghead` / `.cardhead`
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "#${item.ordinal}",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        color = scheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.width(6.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(scheme.primary.copy(alpha = 0.12f))
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    ) {
                        Text(
                            text = badgeText,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            color = scheme.primary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = "${item.source} · ~${estTokens} tok",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.5.sp,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = item.time,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.5.sp,
                        color = scheme.onSurfaceVariant,
                    )
                }

                Spacer(Modifier.height(7.dp))

                // Verbatim Original Text (`.world-line` / `.monolog-body`)
                SelectionContainer {
                    Text(
                        text = item.text.ifBlank { item.rawJson },
                        fontFamily = if (isAssistant) FontFamily.Default else FontFamily.Monospace,
                        fontSize = 13.5.sp,
                        lineHeight = 19.sp,
                        color = scheme.onSurface,
                    )
                }

                Spacer(Modifier.height(7.dp))

                // Footer: Receipt State + Folded Raw JSON Toggle (`.foldhead`)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = item.state,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.5.sp,
                        color = scheme.primary.copy(alpha = 0.85f),
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = "复制原文",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.5.sp,
                        color = scheme.onSurfaceVariant,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable { onCopy("Console #${item.ordinal}", item.text.ifBlank { item.rawJson }) }
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = if (rawExpanded) "原始帧 JSON ▴" else "原始帧 JSON (${item.rawJson.length} chars) ▾",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.5.sp,
                        color = scheme.primary,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable { rawExpanded = !rawExpanded }
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }

                AnimatedVisibility(
                    visible = rawExpanded,
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    Column {
                        Spacer(Modifier.height(6.dp))
                        SelectionContainer {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(scheme.surfaceContainerHigh.copy(alpha = 0.65f))
                                    .padding(10.dp),
                            ) {
                                Text(
                                    text = item.rawJson,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    lineHeight = 16.sp,
                                    color = scheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
