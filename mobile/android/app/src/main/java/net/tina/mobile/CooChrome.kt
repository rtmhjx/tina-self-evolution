package net.tina.mobile

import android.app.Activity
import android.view.View
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import java.util.function.Consumer

class CooHeader private constructor(
    activity: Activity,
    private val avatar: View,
    title: String,
    initialStatus: String,
    showHelp: Boolean,
    private val onBack: Runnable,
    private val onHelp: Runnable,
) {
    private var currentStatus by mutableStateOf(initialStatus)
    val view: View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                val colors = CooAppearance.v2Colors(activity)
                Row(
                    Modifier.fillMaxWidth().height(56.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Surface(
                        onClick = onBack::run,
                        shape = RoundedCornerShape(12.dp),
                        color = colors.surface,
                        border = BorderStroke(1.dp, colors.line),
                        modifier = Modifier.size(38.dp).semantics { contentDescription = "返回主界面" },
                    ) {
                        Box(contentAlignment = Alignment.Center) { ChromeGlyph("back", colors.text) }
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(title, color = colors.text, fontSize = 17.sp, fontWeight = FontWeight.Bold,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (currentStatus.isNotBlank()) {
                            Row(
                                Modifier.background(colors.inset, CircleShape).padding(horizontal = 6.dp, vertical = 1.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(Modifier.size(6.dp).background(colors.ok, CircleShape))
                                Text(currentStatus, color = colors.muted, fontSize = 11.sp, lineHeight = 14.sp,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                    if (showHelp) {
                        Box(
                            Modifier.size(34.dp).clip(CircleShape)
                                .clickable(onClick = onHelp::run, role = Role.Button)
                                .semantics { contentDescription = "查看本页使用说明" },
                            contentAlignment = Alignment.Center,
                        ) { ChromeGlyph("help", colors.muted) }
                    }
                    AndroidView(factory = {
                        (avatar.parent as? android.view.ViewGroup)?.removeView(avatar)
                        avatar
                    }, modifier = Modifier.size(34.dp).clip(RoundedCornerShape(11.dp)))
                }
            }
        }
    }

    fun setStatus(value: String) { currentStatus = value }

    companion object {
        @JvmStatic
        fun create(
            activity: Activity,
            avatar: View,
            title: String,
            status: String,
            showHelp: Boolean,
            onBack: Runnable,
            onHelp: Runnable,
        ): CooHeader = CooHeader(activity, avatar, title, status, showHelp, onBack, onHelp)
    }
}

object CooHostTabs {
    private val tabs = listOf(
        "settings" to "连接与路由",
        "htina_claim" to "领取密钥",
        "appearance" to "主题与气泡",
        "pet" to "桌宠与感知",
        "notifications" to "通知规则",
    )

    @JvmStatic
    fun create(activity: Activity, currentTab: String, onSelect: Consumer<String>): View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent {
            CooExpressiveTheme {
                val selected = if (currentTab in listOf("screen", "camera", "audio")) "pet" else currentTab
                CooSegments(tabs, selected, CooAppearance.v2Colors(activity),
                    Modifier.padding(top = 2.dp, bottom = 10.dp), scrollable = true, onSelect = onSelect::accept)
            }
        }
    }
}

@Composable
internal fun CooSegments(
    items: List<Pair<String, String>>,
    selected: String,
    colors: CooV2Colors,
    modifier: Modifier = Modifier,
    scrollable: Boolean = false,
    onSelect: (String) -> Unit,
) {
    Row(
        modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(colors.soft)
            .then(if (scrollable) Modifier.horizontalScroll(rememberScrollState()) else Modifier)
            .selectableGroup().padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        items.forEach { (key, label) ->
            val active = selected == key
            Box(
                (if (scrollable) Modifier else Modifier.weight(1f))
                    .clip(RoundedCornerShape(11.dp)).background(if (active) colors.surface else Color.Transparent)
                    .selectable(active, role = Role.Tab) { onSelect(key) }
                    .padding(horizontal = 10.dp, vertical = 9.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(label, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                    color = if (active) colors.text else colors.muted)
            }
        }
    }
}

private val chromePaths = mapOf(
    "back" to "M15 5L8 12L15 19M9 12H20",
    "help" to "M12 3A9 9 0 1 0 12 21A9 9 0 1 0 12 3M9.5 9A2.5 2.5 0 1 1 13 11.3Q12 12 12 14M12 17H12.1",
).mapValues { (_, path) -> PathParser().parsePathString(path).toPath() }

@Composable
private fun ChromeGlyph(name: String, color: Color) {
    Canvas(Modifier.size(20.dp)) {
        scale(size.width / 24f, size.height / 24f, pivot = Offset.Zero) {
            drawPath(chromePaths.getValue(name), color, style = Stroke(1.65f, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}
