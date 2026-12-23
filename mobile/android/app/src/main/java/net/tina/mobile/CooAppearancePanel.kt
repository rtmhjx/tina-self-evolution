package net.tina.mobile

import android.app.Activity
import android.os.Build
import android.view.View
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

object CooAppearancePanel {
    /** [onChange] recreates the activity for palette changes; bubble, avatar, and wallpaper choices apply without it. */
    @JvmStatic
    fun create(
        activity: Activity,
        onChange: Runnable,
        onPickBackground: Runnable,
        onPickUserAvatar: Runnable = Runnable {},
        onPickBotAvatar: Runnable = Runnable {},
    ): View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                AppearanceContent(activity, onChange, onPickBackground, onPickUserAvatar, onPickBotAvatar)
            }
        }
    }
}

@Composable
private fun SectionTitle(text: String, hint: String? = null) {
    Column(Modifier.padding(top = 6.dp, start = 2.dp)) {
        Text(text, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
        if (hint != null) Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun AppearanceContent(
    activity: Activity,
    onChange: Runnable,
    onPickBackground: Runnable,
    onPickUserAvatar: Runnable,
    onPickBotAvatar: Runnable,
) {
    val colors = CooAppearance.v2Colors(activity)
    val compact = CooAppearance.isCompact(activity)
    val gap = if (compact) 8.dp else 12.dp
    val selectedMode = CooAppearance.mode(activity)
    val dynamic = CooAppearance.dynamic(activity) && Build.VERSION.SDK_INT >= 31
    val theme = CooAppearance.theme(activity)
    val dark = CooAppearance.isDark(activity)
    var bubble by remember { mutableStateOf(CooAppearance.bubble(activity)) }
    var bubbleAlpha by remember { mutableFloatStateOf(CooAppearance.bubbleAlpha(activity)) }
    var backdrop by remember { mutableStateOf(CooAppearance.backdrop(activity)) }
    var scrim by remember { mutableFloatStateOf(CooAppearance.scrim(activity)) }
    var avatarTick by remember { mutableIntStateOf(0) }
    val image = remember(backdrop) { if (backdrop == CooAppearance.BACKDROP_IMAGE) CooAppearance.backgroundImage(activity) else null }
    val userAvatar = remember(avatarTick) { CooAppearance.userAvatarImage(activity) }
    val botAvatar = remember(avatarTick) { CooAppearance.botAvatarImage(activity) }
    val style = CooChatStyle(bubble, bubbleAlpha, backdrop, scrim, image, userAvatar, botAvatar)

    Column(
        Modifier.fillMaxSize().background(colors.bg).verticalScroll(rememberScrollState())
            .padding(top = gap, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(gap),
    ) {
        Text("设置与偏好", color = colors.text, fontSize = 20.sp, fontWeight = FontWeight.Bold)
        AppearanceCard("外观与主题", colors, gap) {
            Text("主题模式", color = colors.textSoft, style = MaterialTheme.typography.labelLarge)
            CooSegments(listOf(CooAppearance.SYSTEM to "跟随系统", CooAppearance.LIGHT to "浅色", CooAppearance.DARK to "深色"),
                selectedMode, colors) { value ->
                if (selectedMode != value) {
                    CooAppearance.setMode(activity, value)
                    onChange.run()
                }
            }
            Text("界面密度", color = colors.textSoft, style = MaterialTheme.typography.labelLarge)
            CooSegments(listOf("comfort" to "舒适", "compact" to "紧凑"), if (compact) "compact" else "comfort", colors) { value ->
                val next = value == "compact"
                if (next != compact) {
                    CooAppearance.setCompact(activity, next)
                    onChange.run()
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("动态取色", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
                    Text(if (Build.VERSION.SDK_INT >= 31) "跟随系统壁纸配色" else "Android 12 及以上可用",
                        style = MaterialTheme.typography.bodySmall, color = colors.muted)
                }
                Switch(checked = dynamic, enabled = Build.VERSION.SDK_INT >= 31, onCheckedChange = {
                    CooAppearance.setDynamic(activity, it)
                    onChange.run()
                })
            }
            Text("高定配色", color = colors.textSoft, style = MaterialTheme.typography.labelLarge)
            CooAppearance.themes.chunked(2).forEach { pair ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
                    pair.forEach { spec ->
                        ThemeCard(spec, dark, active = spec.key == theme.key && !dynamic, Modifier.weight(1f)) {
                            if (spec.key != theme.key || dynamic) {
                                CooAppearance.setTheme(activity, spec.key)
                                if (dynamic) CooAppearance.setDynamic(activity, false)
                                onChange.run()
                            }
                        }
                    }
                    if (pair.size == 1) Spacer(Modifier.weight(1f))
                }
            }
        }
        AppearanceCard("聊天气泡与壁纸", colors, gap) {
            CooChatPreview(style, Modifier.fillMaxWidth())

            SectionTitle("对话头像")
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
                listOf(false, true).forEach { user ->
                    Surface(Modifier.weight(1f), shape = RoundedCornerShape(14.dp), color = colors.inset,
                        border = BorderStroke(1.dp, colors.line)) {
                        Column(Modifier.padding(8.dp), horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Avatar(user = user, style = style, sizeDp = 48)
                            Text(if (user) "我的头像" else "对方头像",
                                style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Bold)
                            TextButton(onClick = if (user) onPickUserAvatar::run else onPickBotAvatar::run) { Text("更换头像") }
                            if ((if (user) userAvatar else botAvatar) != null) {
                                TextButton(onClick = {
                                    if (user) CooAppearance.resetUserAvatar(activity) else CooAppearance.resetBotAvatar(activity)
                                    avatarTick++
                                }) { Text("恢复默认") }
                            }
                        }
                    }
                }
            }

            SectionTitle("气泡造型")
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                listOf(CooAppearance.BUBBLE_CLASSIC to "经典圆角", CooAppearance.BUBBLE_TAIL to "灵动带尾", CooAppearance.BUBBLE_GLASS to "通透毛玻璃").forEach { (value, title) ->
                    val active = bubble == value
                    Column(Modifier.weight(1f).clip(RoundedCornerShape(20.dp))
                        .background(if (active) MaterialTheme.colorScheme.secondaryContainer.copy(alpha = .55f) else MaterialTheme.colorScheme.surfaceContainerLow)
                        .border(if (active) 2.dp else 0.dp, if (active) MaterialTheme.colorScheme.primary else Color.Transparent, RoundedCornerShape(20.dp))
                        .clickable { bubble = value; CooAppearance.setBubble(activity, value) }
                        .semantics(mergeDescendants = true) { contentDescription = "气泡造型：$title" }
                        .padding(vertical = 14.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Box(Modifier.size(width = 76.dp, height = 44.dp).clip(RoundedCornerShape(12.dp))
                            .background(Brush.linearGradient(listOf(MaterialTheme.colorScheme.primaryContainer, MaterialTheme.colorScheme.tertiary.copy(alpha = .35f)))),
                            contentAlignment = Alignment.Center) {
                            CooBubble(true, style.copy(bubble = value, bubbleAlpha = maxOf(bubbleAlpha, .6f))) { ink ->
                                Text("Hi~", color = ink, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp))
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        Text(title, style = MaterialTheme.typography.labelLarge, fontWeight = if (active) FontWeight.Bold else FontWeight.Medium)
                    }
                }
            }
            LabeledSlider("气泡不透明度", "${(bubbleAlpha * 100).toInt()}%", bubbleAlpha, .35f..1f,
                onChange = { bubbleAlpha = it }, onDone = { CooAppearance.setBubbleAlpha(activity, bubbleAlpha) })

            SectionTitle("聊天背景", "预设渐变，或从相册选一张图片")
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                CooAppearance.backdrops.forEach { preset ->
                    val colors = (if (dark) preset.dark else preset.light).map { Color(it) }
                    BackdropTile(preset.title, backdrop == preset.key,
                        if (colors.isEmpty()) Brush.linearGradient(listOf(MaterialTheme.colorScheme.background, MaterialTheme.colorScheme.surfaceContainer))
                        else Brush.linearGradient(colors)) {
                        backdrop = preset.key; CooAppearance.setBackdrop(activity, preset.key)
                    }
                }
                BackdropTile(if (image != null) "相册图片 · 更换" else "＋ 相册图片", backdrop == CooAppearance.BACKDROP_IMAGE,
                    Brush.linearGradient(listOf(MaterialTheme.colorScheme.secondaryContainer, MaterialTheme.colorScheme.primaryContainer))) {
                    onPickBackground.run()
                }
            }
            LabeledSlider("背景遮罩浓度", "${(scrim * 100).toInt()}%", scrim, 0f..0.9f,
                onChange = { scrim = it }, onDone = { CooAppearance.setScrim(activity, scrim) })
        }
    }
}

@Composable
private fun AppearanceCard(title: String, colors: CooV2Colors, gap: Dp, content: @Composable ColumnScope.() -> Unit) {
    Surface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(18.dp), color = colors.surface,
        contentColor = colors.text, border = BorderStroke(1.dp, colors.line)) {
        Column(Modifier.padding(if (gap == 8.dp) 12.dp else 15.dp), verticalArrangement = Arrangement.spacedBy(gap)) {
            Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            content()
        }
    }
}

@Composable
private fun ThemeCard(spec: CooThemeSpec, dark: Boolean, active: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val scheme = remember(spec, dark) { CooAppearance.scheme(spec, dark) }
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier.clip(shape).background(scheme.background)
            .border(1.dp, if (active) MaterialTheme.colorScheme.primary else scheme.outlineVariant, shape)
            .clickable(onClick = onClick).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
            listOf(scheme.primary, scheme.secondaryContainer, scheme.tertiary, scheme.surfaceContainerHigh).forEach {
                Box(Modifier.size(13.dp).background(it, CircleShape))
            }
            if (active) {
                Spacer(Modifier.weight(1f))
                Text("✓", color = scheme.primary, fontWeight = FontWeight.Bold)
            }
        }
        Text(spec.title, color = scheme.onSurface, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
        Text(spec.subtitle, color = scheme.onSurfaceVariant, style = MaterialTheme.typography.labelSmall,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun BackdropTile(title: String, active: Boolean, brush: Brush, onClick: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.width(78.dp)) {
        Box(Modifier.size(width = 70.dp, height = 96.dp).clip(RoundedCornerShape(16.dp)).background(brush)
            .border(if (active) 2.5.dp else 1.dp, if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(16.dp))
            .clickable(onClick = onClick).semantics { contentDescription = "聊天背景：$title" }, contentAlignment = Alignment.Center) {
            if (active) Text("✓", color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold, fontSize = 18.sp)
        }
        Spacer(Modifier.height(5.dp))
        Text(title, style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
            color = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun LabeledSlider(title: String, value: String, current: Float, range: ClosedFloatingPointRange<Float>,
                          onChange: (Float) -> Unit, onDone: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 14.dp)) {
        Row(Modifier.padding(horizontal = 3.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            Text(value, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
        }
        Slider(value = current, onValueChange = onChange, valueRange = range, onValueChangeFinished = onDone)
    }
}
