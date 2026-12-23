package net.tina.mobile

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal val BambuTopBarHeight = 64.dp

internal class BambuColors(colors: CooV2Colors, dark: Boolean) {
    val surface = if (dark) Color(0xFF1A1A1C) else colors.surface
    val search = if (dark) Color(0xFF2B2B2D) else colors.soft
    val online = if (dark) Color(0xFF00C853) else Color(0xFF00AE42)
    val text = if (dark) Color.White else colors.text
    val muted = if (dark) Color(0xFF8E8E93) else colors.muted
    val divider = if (dark) Color(0xFF2A2A2C) else colors.line
    val scrim = Color.Black.copy(alpha = if (dark) 0.6f else 0.45f)
}

@Composable
internal fun BambuTopBar(
    agent: CooAgent,
    colors: BambuColors,
    expanded: Boolean,
    editing: Boolean,
    onToggle: () -> Unit,
    onEdit: () -> Unit,
    onConnect: () -> Unit,
    userAvatarSlot: (@Composable () -> Unit)? = null,
) {
    val triangleAlpha by animateFloatAsState(if (expanded) 0f else 1f, label = "设备菜单")
    Row(
        Modifier.fillMaxWidth().background(colors.surface).statusBarsPadding().height(BambuTopBarHeight).padding(start = 16.dp, end = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (userAvatarSlot != null) {
            Box(Modifier.size(34.dp).clip(CircleShape), contentAlignment = Alignment.Center) { userAvatarSlot() }
            Spacer(Modifier.width(12.dp))
        }
        Column(
            Modifier.weight(1f).clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button, onClickLabel = if (expanded) "收起设备列表" else "展开设备列表", onClick = onToggle)
                .padding(vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(verticalAlignment = Alignment.Bottom) {
                Text(agent.name, Modifier.weight(1f, fill = false).alignByBaseline(), color = colors.text,
                    fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Canvas(Modifier.padding(start = 4.dp).size(8.dp).alignBy { it.measuredHeight }.alpha(triangleAlpha)) {
                    drawPath(Path().apply {
                        moveTo(size.width, 0f)
                        lineTo(size.width, size.height)
                        lineTo(0f, size.height)
                        close()
                    }, colors.text)
                }
            }
            AgentStatus(agent, colors)
        }
        IconButton(onClick = onEdit) {
            BambuIcon(BambuGlyph.Layout, if (editing) colors.online else colors.text,
                Modifier.size(22.dp).semantics { contentDescription = if (editing) "完成布局编辑" else "编辑布局" })
        }
        IconButton(onClick = onConnect) {
            BambuIcon(BambuGlyph.Console, colors.text, Modifier.size(22.dp).semantics { contentDescription = "打开事件流控制台" })
        }
    }
}

@Composable
internal fun BambuDropdownSheet(
    agents: List<CooAgent>,
    activeId: String,
    colors: BambuColors,
    onSelect: (String) -> Unit,
    onAdd: () -> Unit,
    onSync: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var query by remember { mutableStateOf("") }
    val filtered = agents.filter { it.name.contains(query.trim(), ignoreCase = true) || it.id.contains(query.trim(), ignoreCase = true) }
    val shape = RoundedCornerShape(bottomStart = 20.dp, bottomEnd = 20.dp)
    Column(modifier.fillMaxWidth().shadow(12.dp, shape).clip(shape).background(colors.surface)) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 12.dp).fillMaxWidth().height(40.dp)
                .background(colors.search, CircleShape).padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BambuIcon(BambuGlyph.Search, colors.muted, Modifier.size(16.dp))
            BasicTextField(
                value = query, onValueChange = { query = it }, modifier = Modifier.weight(1f), singleLine = true,
                textStyle = TextStyle(color = colors.text, fontSize = 14.sp), cursorBrush = SolidColor(colors.online),
                decorationBox = { field ->
                    Box {
                        if (query.isEmpty()) Text("搜索设备名称或ID", color = colors.muted, fontSize = 14.sp)
                        field()
                    }
                },
            )
        }
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 320.dp).padding(horizontal = 16.dp)) {
            if (filtered.isEmpty()) item { Text("没有匹配的设备", Modifier.padding(vertical = 16.dp), color = colors.muted) }
            items(filtered, key = { it.id }) { agent ->
                val selected = agent.id == activeId
                Row(
                    Modifier.fillMaxWidth().selectable(selected = selected, role = Role.RadioButton) { onSelect(agent.id) }
                        .heightIn(min = 58.dp).padding(vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(agent.name, color = colors.text, fontSize = 16.5.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        AgentStatus(agent, colors)
                    }
                    if (selected) BambuIcon(BambuGlyph.Check, colors.online, Modifier.size(21.dp))
                }
            }
        }
        HorizontalDivider(thickness = 1.dp, color = colors.divider)
        Row(Modifier.fillMaxWidth().padding(bottom = 14.dp), horizontalArrangement = Arrangement.Center) {
            DropdownAction("+ 添加设备", colors.text, onAdd)
            if (agents.size >= 2) DropdownAction("⇄ 同步布局", colors.text, onSync)
        }
    }
}

@Composable
private fun DropdownAction(label: String, color: Color, onClick: () -> Unit) {
    Text(label, Modifier.clickable(role = Role.Button, onClick = onClick).padding(horizontal = 14.dp, vertical = 12.dp),
        color = color, fontSize = 15.sp, fontWeight = FontWeight.Medium)
}

@Composable
private fun AgentStatus(agent: CooAgent, colors: BambuColors) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        Box(Modifier.size(6.dp).background(if (agent.online) colors.online else colors.muted, CircleShape))
        Text(agent.subtitle, color = colors.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

private enum class BambuGlyph { Layout, Console, Search, Check }

@Composable
private fun BambuIcon(glyph: BambuGlyph, color: Color, modifier: Modifier) {
    Canvas(modifier) {
        val unit = size.minDimension / 24f
        fun at(x: Float, y: Float) = Offset(x * unit, y * unit)
        val stroke = Stroke(width = 1.8f * unit, cap = StrokeCap.Round, join = StrokeJoin.Round)
        fun path(points: List<Offset>, closed: Boolean = false) {
            drawPath(Path().apply {
                moveTo(points.first().x, points.first().y)
                points.drop(1).forEach { lineTo(it.x, it.y) }
                if (closed) close()
            }, color, style = stroke)
        }
        when (glyph) {
            BambuGlyph.Layout -> {
                drawRoundRect(color, at(2.5f, 4f), Size(19f * unit, 16f * unit), CornerRadius(3.5f * unit), style = stroke)
                path(listOf(at(12f, 7.5f), at(16f, 9.75f), at(16f, 14.25f), at(12f, 16.5f),
                    at(8f, 14.25f), at(8f, 9.75f)), closed = true)
                drawCircle(color, 1.15f * unit, at(12f, 12f))
            }
            BambuGlyph.Console -> {
                path(listOf(at(3f, 8f), at(3f, 3f), at(8f, 3f)))
                path(listOf(at(16f, 3f), at(21f, 3f), at(21f, 8f)))
                path(listOf(at(21f, 16f), at(21f, 21f), at(16f, 21f)))
                path(listOf(at(8f, 21f), at(3f, 21f), at(3f, 16f)))
                path(listOf(at(8f, 9f), at(11f, 12f), at(8f, 15f)))
                path(listOf(at(13f, 15f), at(16f, 15f)))
            }
            BambuGlyph.Search -> {
                drawCircle(color, 6f * unit, at(10f, 10f), style = stroke)
                path(listOf(at(14.5f, 14.5f), at(20.5f, 20.5f)))
            }
            BambuGlyph.Check -> path(listOf(at(4.5f, 12f), at(9.5f, 17f), at(20f, 6.5f)))
        }
    }
}
