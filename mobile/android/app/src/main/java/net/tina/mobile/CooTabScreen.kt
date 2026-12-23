package net.tina.mobile

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.activity.ComponentActivity
import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.function.Consumer

private data class CooTile(val id: String, val title: String, val symbol: String, val feature: String = "")

private val cooTiles = listOf(
    CooTile("builtin:provider", "Provider 设置", "◇"),
    CooTile("builtin:pet", "桌宠形象", "♡", "pet"),
    CooTile("builtin:system", "System 提示词", "¶"),
    CooTile("builtin:console", "事件流控制台", "›_", "events"),
    CooTile("builtin:screen", "屏幕感知", "▣", "screen"),
    CooTile("builtin:camera", "镜头观察", "◎", "camera"),
    CooTile("builtin:audio", "麦克风中继", "∿", "audio"),
    CooTile("builtin:notifications", "默认通知规则", "♪", "notifications"),
    CooTile("builtin:market", "扩展商城", "⊞", "market"),
).associateBy(CooTile::id)

private sealed interface CooTabDialog {
    data object AddHost : CooTabDialog
    data object Sync : CooTabDialog
    data object Provider : CooTabDialog
    data object System : CooTabDialog
    data class Items(val banner: Boolean, val slot: Int? = null) : CooTabDialog
    data class World(val id: String) : CooTabDialog
}

private class CooTabActions(private val scope: CoroutineScope, private val activity: Activity) {
    var busy by mutableStateOf(false)
        private set

    fun <T> run(work: () -> T, onDone: (T) -> Unit = {}) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                onDone(withContext(Dispatchers.IO) { work() })
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                notice(failure.message ?: "操作未完成，请重试")
            } finally {
                busy = false
            }
        }
    }

    fun notice(message: String) = android.widget.Toast.makeText(activity, message, android.widget.Toast.LENGTH_SHORT).show()
}

@Composable
fun CooTabScreen(
    activity: Activity,
    runtimeStatus: String,
    userAvatarSlot: (@Composable () -> Unit)? = null,
    onOpenHostFeature: (String) -> Unit,
) {
    LocalConfiguration.current
    val colors = CooAppearance.v2Colors(activity)
    val bambu = BambuColors(colors, CooAppearance.isDark(activity))
    val runtime = remember(activity) { MobileRuntime.get(activity) }
    val store = remember(activity) { CooLayoutStore.fromContext(activity) }
    val scope = rememberCoroutineScope()
    val actions = remember(scope, activity) { CooTabActions(scope, activity) }
    var liveStatus by remember { mutableStateOf(runtimeStatus) }
    var eventVersion by remember { mutableIntStateOf(0) }
    var generation by remember(runtime) { mutableLongStateOf(runtime.generation()) }
    var activeId by remember(activity) { mutableStateOf(CooAgentRegistry.activeId(activity)) }
    var agents by remember { mutableStateOf(emptyList<CooAgent>()) }
    var expanded by remember { mutableStateOf(false) }
    var editing by remember(activeId) { mutableStateOf(false) }
    var dialog by remember(activeId) { mutableStateOf<CooTabDialog?>(null) }
    var layout by remember(store, activeId) { mutableStateOf(store.load(activeId)) }
    var refresh by remember(activeId) { mutableIntStateOf(0) }

    DisposableEffect(runtime, activity) {
        val observer = object : MobileRuntime.Observer {
            override fun onStatus(text: String, recordsChanged: Boolean) {
                liveStatus = text
                generation = runtime.generation()
                activeId = CooAgentRegistry.activeId(activity)
                if (recordsChanged) eventVersion++
            }
        }
        runtime.addObserver(observer)
        onDispose { runtime.removeObserver(observer) }
    }

    LaunchedEffect(runtimeStatus) { liveStatus = runtimeStatus }
    LaunchedEffect(activity, activeId, liveStatus, generation) {
        val result = readCoo { CooAgentRegistry.list(activity, liveStatus) }
        result.onSuccess { agents = it }.onFailure { actions.notice("设备列表读取失败") }
    }

    val activeAgent = agents.firstOrNull { it.id == activeId }
        ?: CooAgent(activeId, "Coo 主机", "待连接", false, CooAgent.Kind.PRIMARY_HOST)
    val privateSession = activeId.startsWith("private:")
    val target by produceState<CooTabTarget?>(null, activity, activeId, generation) {
        value = null
        if (!privateSession) value = readCoo { CooTabTarget(activity, activeId) }.getOrNull()
    }
    val currentTarget = target?.takeIf { it.agentId == activeId }
    var catalog by remember(activeId, currentTarget) { mutableStateOf(CooTabCatalog()) }
    LaunchedEffect(currentTarget, refresh, activeAgent.online) {
        if (currentTarget == null || currentTarget.connection.endpoint.isEmpty()) return@LaunchedEffect
        while (true) {
            catalog = currentTarget.catalog()
            delay(30_000)
        }
    }
    val events by produceState(emptyMap<String, WorldHint>(), currentTarget, eventVersion, refresh) {
        val endpoint = currentTarget?.endpoint.orEmpty()
        value = if (endpoint.isEmpty()) emptyMap() else readCoo {
            val latest = mutableMapOf<String, WorldHint>()
            LocalStore.get(activity).events(endpoint, 200).mapNotNull(WorldHint::from).forEach { hint ->
                if (hint.cursor > (latest[hint.source]?.cursor ?: Long.MIN_VALUE)) latest[hint.source] = hint
            }
            latest.toMap()
        }.getOrDefault(emptyMap())
    }

    val worlds = catalog.worlds.orEmpty().associateBy(CooTabWorld::itemId)
    val hints = worlds.values.mapNotNull { world ->
        val hint = listOfNotNull(
            events[world.sourceId], events[world.id],
            events[world.id.replace('-', '_')], events[world.id.replace('_', '-')],
        ).maxByOrNull(WorldHint::cursor)
        hint?.let { world.id to it }
    }.toMap()
    val items = cooTiles + worlds.mapValues { (id, world) -> CooTile(id, world.name, "◈") }
    val dismiss = { dialog = null }
    val selectItem: (String) -> Unit = { id ->
        when (id) {
            "builtin:provider" -> dialog = CooTabDialog.Provider
            "builtin:system" -> dialog = CooTabDialog.System
            in worlds -> dialog = CooTabDialog.World(id)
            else -> cooTiles[id]?.let { onOpenHostFeature(it.feature) }
        }
    }
    val toggleWorld: (CooTabWorld, Boolean) -> Unit = { world, enabled ->
        currentTarget?.let { selected ->
            actions.run({ selected.setEnabled(world, enabled) }) { observed ->
                catalog = catalog.copy(worlds = observed)
                refresh++
            }
        }
    }
    val openPanel: (CooTabWorld) -> Unit = { world ->
        currentTarget?.let { selected ->
            actions.run(selected::requireCurrent) {
                if (WorldPanelActivity.allowedUrl(world.panelUrl)) {
                    selected.host.openPanel(activity, world.panelUrl, world.name)
                }
            }
        }
    }

    BackHandler(expanded || editing) { if (expanded) expanded = false else editing = false }
    Box(Modifier.fillMaxSize().background(colors.bg)) {
        key(activeId) {
            Column(Modifier.fillMaxSize().statusBarsPadding().padding(top = BambuTopBarHeight).verticalScroll(rememberScrollState())
                .padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                layout.banners.forEachIndexed { index, id ->
                    val world = worlds[id]
                    val controls: (@Composable () -> Unit)? = if (editing) ({
                        SlotActions(index, layout.banners.size, colors,
                            onMove = { layout = store.moveBanner(activeId, index, it) },
                            onRemove = { layout = store.removeBannerAt(activeId, index) })
                    }) else null
                    when {
                        id == null -> {
                            EmptyBanner(colors, editing) { dialog = CooTabDialog.Items(banner = true, slot = index) }
                            controls?.invoke()
                        }
                        world != null -> WorldBanner(world, hints[world.id], colors, actions.busy,
                            onClick = { selectItem(id) }, onLongClick = { editing = true }, onToggle = { toggleWorld(world, it) },
                            onOpen = if (catalog.adapted(world)) ({ openPanel(world) }) else null, controls = controls)
                        id == "builtin:pet" -> PetBanner(activity, colors, onOpen = { selectItem(id) },
                            onWardrobe = { onOpenHostFeature("wardrobe") }, onLongClick = { editing = true },
                            controls = controls, actions = actions)
                        else -> {
                            val tile = items[id]
                            val subtitle = if (id == "builtin:provider") catalog.model?.modelSummary() ?: "模型状态暂不可用"
                                else if (tile == null) "当前设备暂不可用" else ""
                            TileBanner(tile?.title ?: id.removePrefix("world:"), subtitle, tile?.symbol ?: "◈", colors,
                                onClick = { if (tile != null) selectItem(id) }, onLongClick = { editing = true }, controls = controls)
                        }
                    }
                }
                if (layout.banners.size < CooLayoutStore.MAX_BANNERS || null in layout.banners) {
                    TextButton(onClick = { dialog = CooTabDialog.Items(banner = true) }) { Text("+ 添加大横幅") }
                }
                ShortcutGrid(layout, items, editing, colors, onClick = selectItem, onEdit = { editing = true },
                    onAdd = { dialog = CooTabDialog.Items(banner = false, slot = it) },
                    onMove = { from, to -> layout = store.moveGrid(activeId, from, to) },
                    onRemove = { layout = store.removeGridAt(activeId, it) },
                    onPromote = { layout = store.promoteGridAt(activeId, it) })
                AllWorlds(catalog.worlds, hints, colors, activeAgent.endpoint.isNotEmpty() && !privateSession,
                    onRetry = { refresh++ }) { world ->
                    WorldBanner(world, hints[world.id], colors, actions.busy, onClick = { selectItem(world.itemId) },
                        onToggle = { toggleWorld(world, it) })
                }
            }
        }
        AnimatedVisibility(expanded, enter = fadeIn(), exit = fadeOut()) {
            Box(Modifier.fillMaxSize().background(bambu.scrim).clickable(
                interactionSource = remember { MutableInteractionSource() }, indication = null,
                onClickLabel = "收起设备列表", onClick = { expanded = false },
            ))
        }
        Column {
            BambuTopBar(activeAgent, bambu, expanded, editing, onToggle = { expanded = !expanded },
                onEdit = { expanded = false; editing = !editing }, onConnect = {
                    expanded = false
                    onOpenHostFeature("events")
                }, userAvatarSlot = userAvatarSlot)
            if (expanded) {
                BambuDropdownSheet(agents, activeId, bambu, onSelect = { id ->
                    expanded = false
                    if (id != activeId)
                        actions.run({ CooAgentRegistry.select(activity, id) }) {
                            activeId = CooAgentRegistry.activeId(activity)
                            generation = runtime.generation()
                        }
                }, onAdd = { expanded = false; dialog = CooTabDialog.AddHost },
                    onSync = { expanded = false; dialog = CooTabDialog.Sync },
                    modifier = Modifier.pointerInput(Unit) { awaitPointerEventScope { while (true) awaitPointerEvent() } })
            }
        }
    }

    when (val panel = dialog) {
        CooTabDialog.AddHost -> AddHostPanel(
            activity = activity,
            colors = colors,
            busy = actions.busy,
            onClose = dismiss,
            onConnectCloud = { input, label ->
                actions.run({ connectCloudBot(activity, input, label) }) { (host, summary) ->
                    generation = runtime.generation()
                    activeId = host.id
                    actions.notice(summary)
                    dismiss()
                }
            },
            onSaveRelay = { name, key ->
                actions.run({ CooAgentRegistry.addPublicRelay(activity, key, name) }) { host ->
                    generation = runtime.generation()
                    activeId = host.id
                    actions.notice("已切换公网中转")
                    dismiss()
                }
            },
            onSaveDirect = { name, address, lan, token ->
                actions.run({ CooAgentRegistry.addHost(activity, name, address, lan, token) }) { host ->
                    generation = runtime.generation()
                    activeId = host.id
                    dismiss()
                }
            },
            onNotice = actions::notice,
        )
        CooTabDialog.Sync -> CooPanel("同步布局", colors, dismiss) {
            Text("复制到 ${activeAgent.name}", color = colors.muted)
            val canSync = privateSession || currentTarget?.connection?.endpoint?.isEmpty() == true || catalog.worlds != null
            if (!canSync) {
                Text("需先读取当前设备的 World 列表。", color = colors.muted)
                TextButton(onClick = { refresh++ }) { Text("刷新") }
            }
            agents.filter { it.id != activeId }.forEach { source ->
                PanelOption(source.name, colors, enabled = canSync) {
                    layout = store.syncFrom(source.id, activeId, items.keys)
                    dismiss()
                }
            }
        }
        CooTabDialog.Provider -> ProviderPanel(currentTarget, catalog.model, colors, actions, dismiss) { refresh++ }
        CooTabDialog.System -> SystemPanel(currentTarget, colors, actions, dismiss)
        is CooTabDialog.Items -> CooPanel(if (panel.banner) "添加大横幅" else "添加快捷格", colors, dismiss) {
            val used = if (panel.banner) layout.banners else layout.grid
            val available = items.values.filter { it.id !in used }
            if (available.isEmpty()) Text("没有可添加的功能", color = colors.muted)
            available.forEach { item ->
                PanelOption(item.title, colors) {
                    layout = if (panel.banner) store.addBanner(activeId, item.id, panel.slot)
                        else store.addGrid(activeId, item.id, panel.slot)
                    dismiss()
                }
            }
        }
        is CooTabDialog.World -> worlds[panel.id]?.let { world ->
            WorldPanel(activity, world, hints[world.id], catalog.adapted(world), colors, currentTarget, actions, dismiss,
                onToggle = { toggleWorld(world, it) }, onToggleVisible = { visible ->
                    currentTarget?.let { selected ->
                        actions.run({ selected.setVisible(world, visible) }) { observed ->
                            catalog = catalog.copy(worlds = observed)
                            refresh++
                        }
                    }
                }, onRestart = {
                    currentTarget?.let { selected -> actions.run({ selected.restart(world) }) { refresh++ } }
                }, onOpen = { openPanel(world) })
        }
        null -> Unit
    }
}

@Composable
private fun TileBanner(
    title: String,
    subtitle: String,
    symbol: String,
    colors: CooV2Colors,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    controls: (@Composable () -> Unit)?,
    icon: @Composable () -> Unit = { TileIcon(symbol, colors) },
    trailing: (@Composable () -> Unit)? = null,
) {
    val shape = RoundedCornerShape(18.dp)
    Column(Modifier.fillMaxWidth().clip(shape).background(colors.surface)
        .combinedClickable(role = Role.Button, onClick = onClick, onLongClickLabel = "编辑布局", onLongClick = onLongClick)
        .padding(14.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            icon()
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(title, color = colors.text, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (subtitle.isNotEmpty()) Text(subtitle, color = colors.muted, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            trailing?.invoke()
        }
        controls?.invoke()
    }
}

@Composable
private fun TileIcon(symbol: String, colors: CooV2Colors) {
    Box(Modifier.size(42.dp).background(colors.brandSoft, RoundedCornerShape(13.dp)), contentAlignment = Alignment.Center) {
        Text(symbol, fontSize = 22.sp, color = colors.brandInk)
    }
}

private fun Modifier.dashedFrame(color: Color, radius: Float = 12f): Modifier = drawBehind {
    val strokeWidth = 1.dp.toPx()
    val inset = strokeWidth / 2
    drawRoundRect(color, topLeft = Offset(inset, inset), size = Size(size.width - strokeWidth, size.height - strokeWidth),
        cornerRadius = CornerRadius(radius.dp.toPx()), style = Stroke(strokeWidth,
            pathEffect = PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 4.dp.toPx()))))
}

@Composable
private fun EmptyBanner(colors: CooV2Colors, editing: Boolean, onClick: () -> Unit) {
    val interaction = if (editing) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier
    Box(Modifier.fillMaxWidth().height(54.dp).dashedFrame(colors.lineStrong).clip(RoundedCornerShape(12.dp))
        .then(interaction), contentAlignment = Alignment.Center) {
        Text(if (editing) "+ 填入同步留空槽位" else "同步留空槽位", color = colors.muted, fontSize = 12.sp)
    }
}

@Composable
private fun SlotActions(
    index: Int,
    count: Int,
    colors: CooV2Colors,
    onMove: (Int) -> Unit,
    onRemove: (() -> Unit)? = null,
    grid: Boolean = false,
) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (grid) Arrangement.Center else Arrangement.End) {
        SlotButton(if (grid) "‹" else "↑", if (grid) "前移" else "上移", index > 0, colors, grid) { onMove(index - 1) }
        SlotButton(if (grid) "›" else "↓", if (grid) "后移" else "下移", index < count - 1, colors, grid) { onMove(index + 1) }
        if (onRemove != null) SlotButton("×", "移除横幅", true, colors, false, onRemove)
    }
}

@Composable
private fun SlotButton(label: String, description: String, enabled: Boolean, colors: CooV2Colors, compact: Boolean, onClick: () -> Unit) {
    Box(Modifier.size(if (compact) 28.dp else 42.dp).clip(CircleShape)
        .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
        .semantics { contentDescription = description }, contentAlignment = Alignment.Center) {
        Text(label, color = if (enabled) colors.text else colors.muted.copy(alpha = 0.45f), fontSize = 17.sp)
    }
}

@Composable
private fun ShortcutGrid(
    layout: CooLayoutStore.AgentLayout,
    items: Map<String, CooTile>,
    editing: Boolean,
    colors: CooV2Colors,
    onClick: (String) -> Unit,
    onEdit: () -> Unit,
    onAdd: (Int?) -> Unit,
    onMove: (Int, Int) -> Unit,
    onRemove: (Int) -> Unit,
    onPromote: (Int) -> Unit,
) {
    val addSlot = layout.grid.size < CooLayoutStore.MAX_GRID
    val count = layout.grid.size + if (addSlot) 1 else 0
    val canPromote = layout.banners.size < CooLayoutStore.MAX_BANNERS || null in layout.banners
    for (start in 0 until count step 4) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (index in start until start + 4) {
                val id = layout.grid.getOrNull(index)
                val tile = id?.let(items::get)
                Column(Modifier.weight(1f).height(if (editing) 127.dp else 78.dp),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    if (id == null) {
                        val isNew = addSlot && index == layout.grid.size
                        if (isNew || editing && index < layout.grid.size) {
                            val line = if (editing) colors.lineStrong else colors.line
                            Box(Modifier.fillMaxWidth().padding(horizontal = 4.dp).height(54.dp).dashedFrame(line)
                                .clickable(role = Role.Button, onClickLabel = "添加快捷格") { onAdd(index.takeUnless { isNew }) },
                                contentAlignment = Alignment.Center) {
                                Text("+", color = colors.muted, fontSize = 20.sp)
                                if (!isNew) Box(Modifier.align(Alignment.TopEnd)) {
                                    SlotButton("×", "移除空槽位", true, colors, true) { onRemove(index) }
                                }
                            }
                        }
                    } else {
                        Box(Modifier.fillMaxWidth()) {
                            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).combinedClickable(
                                role = Role.Button, onClick = { if (tile != null) onClick(id) },
                                onLongClickLabel = "编辑布局", onLongClick = onEdit,
                            ).padding(horizontal = 2.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                                Box(Modifier.height(56.dp), contentAlignment = Alignment.Center) {
                                    TileIcon(tile?.symbol ?: "◈", colors)
                                }
                                Text(tile?.title ?: id.removePrefix("world:"), color = if (tile == null) colors.muted else colors.text,
                                    fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            if (editing) Box(Modifier.align(Alignment.TopEnd).background(colors.soft, CircleShape)) {
                                SlotButton("×", "移除快捷格", true, colors, true) { onRemove(index) }
                            }
                        }
                        if (editing) {
                            SlotActions(index, layout.grid.size, colors, { onMove(index, it) }, grid = true)
                            if (canPromote && id !in layout.banners) {
                                Text("升为大横幅", Modifier.clip(RoundedCornerShape(8.dp))
                                    .clickable(role = Role.Button) { onPromote(index) }.padding(horizontal = 4.dp, vertical = 4.dp),
                                    color = colors.brand, fontSize = 11.sp, maxLines = 1)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PetBanner(
    activity: Activity,
    colors: CooV2Colors,
    onOpen: () -> Unit,
    onWardrobe: () -> Unit,
    onLongClick: () -> Unit,
    controls: (@Composable () -> Unit)?,
    actions: CooTabActions,
) {
    var avatar by remember(activity) { mutableStateOf<Bitmap?>(null) }
    var running by remember { mutableStateOf(PetOverlayService.isRunning()) }
    var status by remember { mutableStateOf(PetOverlayService.status()) }
    DisposableEffect(activity) {
        val observation = PetHeadIcon.observe(activity, Consumer { avatar = it })
        onDispose { observation.close() }
    }
    LaunchedEffect(activity) {
        while (true) {
            running = PetOverlayService.isRunning()
            status = PetOverlayService.status()
            delay(800)
        }
    }
    TileBanner("桌宠形象", status, "♡", colors, onOpen, onLongClick, controls = {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = onWardrobe) { Text("换装") }
        }
        controls?.invoke()
    }, icon = {
        val bitmap = avatar
        if (bitmap == null) TileIcon("♡", colors)
        else Image(bitmap.asImageBitmap(), contentDescription = "桌宠头像", Modifier.size(42.dp).clip(CircleShape))
    }, trailing = {
        Switch(running, { enabled ->
            val service = Intent(activity, PetOverlayService::class.java)
            try {
                when {
                    !enabled -> activity.stopService(service)
                    Settings(activity).managementSettings().endpoint().isEmpty() -> actions.notice("请先连接 Coo")
                    !android.provider.Settings.canDrawOverlays(activity) -> activity.startActivity(
                        Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${activity.packageName}")),
                    )
                    else -> activity.startForegroundService(service)
                }
            } catch (failure: RuntimeException) {
                actions.notice("桌宠暂时无法切换")
            }
        }, Modifier.semantics { contentDescription = "悬浮桌宠" })
    })
}

@Composable
private fun AllWorlds(
    worlds: List<CooTabWorld>?,
    hints: Map<String, WorldHint>,
    colors: CooV2Colors,
    configured: Boolean,
    onRetry: () -> Unit,
    card: @Composable (CooTabWorld) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    var byName by remember { mutableStateOf(false) }
    val visible = worlds.orEmpty().filter { it.name.contains(query.trim(), true) || it.id.contains(query.trim(), true) }
    val sorted = if (byName) visible.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })
        else visible.sortedByDescending { hints[it.id]?.cursor ?: Long.MIN_VALUE }
    Text("全部 World", Modifier.padding(top = 8.dp), color = colors.text, fontSize = 19.sp, fontWeight = FontWeight.Bold)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(query, { query = it }, Modifier.weight(1f), placeholder = { Text("搜索 World", fontSize = 13.sp) }, singleLine = true)
        Row(Modifier.clip(CircleShape).background(colors.soft)) {
            WorldSortOption("按时间", !byName, colors) { byName = false }
            WorldSortOption("按名称", byName, colors) { byName = true }
        }
    }
    when {
        !configured && worlds == null -> Text("当前设备没有可用的 World 连接", color = colors.muted, fontSize = 13.sp)
        worlds == null -> TextButton(onClick = onRetry) { Text("刷新 World 列表") }
        worlds.isEmpty() -> Text("主机没有返回 World", color = colors.muted, fontSize = 13.sp)
        sorted.isEmpty() -> Text("没有匹配的 World", color = colors.muted, fontSize = 13.sp)
    }
    sorted.forEach { world -> key(world.id) { card(world) } }
}

@Composable
private fun WorldSortOption(label: String, selected: Boolean, colors: CooV2Colors, onClick: () -> Unit) {
    Text(label, Modifier.clip(CircleShape).background(if (selected) colors.brandSoft else Color.Transparent)
        .clickable(role = Role.Button, onClick = onClick).padding(horizontal = 9.dp, vertical = 9.dp),
        color = if (selected) colors.brandInk else colors.muted, fontSize = 12.sp, maxLines = 1)
}

@Composable
private fun WorldBanner(
    world: CooTabWorld,
    hint: WorldHint?,
    colors: CooV2Colors,
    busy: Boolean,
    onClick: () -> Unit,
    onToggle: (Boolean) -> Unit,
    onOpen: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
    controls: (@Composable () -> Unit)? = null,
) {
    val shape = RoundedCornerShape(16.dp)
    Column(Modifier.fillMaxWidth().clip(shape).background(if (world.online) colors.surface else colors.inset)
        .combinedClickable(role = Role.Button, onClick = onClick,
            onLongClickLabel = onLongClick?.let { "编辑布局" }, onLongClick = onLongClick).padding(14.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(world.name, color = if (world.online) colors.text else colors.muted,
                    fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text("${world.id} · ${world.status}", color = colors.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(hint?.text ?: world.lampSummary.ifBlank { "暂无提示" }, color = colors.muted, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            WorldSwitch(world, busy, onToggle)
        }
        if (onOpen != null) TextButton(onClick = onOpen, modifier = Modifier.align(Alignment.End)) { Text("打开面板") }
        controls?.invoke()
    }
}

@Composable
private fun WorldSwitch(world: CooTabWorld, busy: Boolean, onToggle: (Boolean) -> Unit) {
    Switch(world.enabled == true, onToggle, enabled = !busy && world.enabled != null,
        modifier = Modifier.semantics { contentDescription = "启用 ${world.name}" })
}

@Composable
private fun CooPanel(title: String, colors: CooV2Colors, onClose: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxWidth().padding(horizontal = 20.dp).widthIn(max = 520.dp).heightIn(max = 620.dp),
            shape = RoundedCornerShape(24.dp), color = colors.surface, contentColor = colors.text) {
            Column(Modifier.padding(18.dp)) {
                Text(title, fontWeight = FontWeight.Bold, fontSize = 20.sp)
                Spacer(Modifier.height(12.dp))
                Column(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
                TextButton(onClick = onClose, modifier = Modifier.align(Alignment.End)) { Text("关闭") }
            }
        }
    }
}

@Composable
private fun PanelOption(label: String, colors: CooV2Colors, enabled: Boolean = true, onClick: () -> Unit) {
    Text(label, Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(colors.soft)
        .clickable(enabled = enabled, role = Role.Button, onClick = onClick).padding(12.dp),
        color = if (enabled) colors.text else colors.muted, fontSize = 14.sp)
}

private fun connectCloudBot(activity: Activity, rawInput: String, customName: String): Pair<CooAgent, String> {
    val pair = CooDockCloudClient.parsePairInput(rawInput)
    val botId = pair?.botId ?: CooDockCloudClient.normalizeBotId(rawInput)
        ?: throw IllegalArgumentException("请粘贴 starpost://pair 配对码，或输入 5-12 位数字 Bot ID")
    var resolvedName = customName.trim().ifBlank { pair?.botName.orEmpty() }
    if (pair != null && CooDockCloudClient.authStatus(activity).hasStarpostSession) {
        val receipt = runCatching { CooDockCloudClient.redeemStarpostPair(activity, pair) }.getOrNull()
        if (resolvedName.isEmpty() && receipt != null) {
            resolvedName = receipt.optString("botName", "")
        }
    }
    val session = CooDockCloudClient.refreshSession(activity, botId, force = true, syncLanProbe = true)
    if (resolvedName.isEmpty() && session.hostName.isNotEmpty()) resolvedName = session.hostName
    val agent = CooAgentRegistry.addCloudBot(activity, botId, resolvedName)
    val lan = CooDockLanDirect.isActive(botId)
    val summary = when {
        session.ready && lan -> "已连接 Bot $botId · 局域网自动直连"
        session.ready -> "已连接 Bot $botId · 阿里云通道"
        else -> "已添加 Bot $botId · 等待电脑端上线（上线后自动发现局域网）"
    }
    return agent to summary
}

private fun decodeQrFromUri(activity: Activity, uri: Uri): String? = runCatching {
    val resolver = activity.contentResolver
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) }
    if (options.outWidth <= 0 || options.outHeight <= 0) return null
    var sample = 1
    while (maxOf(options.outWidth, options.outHeight) / sample > 2200) sample *= 2
    options.inJustDecodeBounds = false
    options.inSampleSize = sample
    val bitmap = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) } ?: return null
    try {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        QRCodeReader().decode(BinaryBitmap(HybridBinarizer(RGBLuminanceSource(bitmap.width, bitmap.height, pixels)))).text
    } finally {
        bitmap.recycle()
    }
}.getOrNull()

@Composable
private fun AddHostPanel(
    activity: Activity,
    colors: CooV2Colors,
    busy: Boolean,
    onClose: () -> Unit,
    onConnectCloud: (String, String) -> Unit,
    onSaveRelay: (String, String) -> Unit,
    onSaveDirect: (String, String, String, String) -> Unit,
    onNotice: (String) -> Unit,
) {
    var mode by remember { mutableStateOf("cloud") }
    var pairInput by remember { mutableStateOf("") }
    var cloudName by remember { mutableStateOf("") }
    var showProofBox by remember { mutableStateOf(false) }
    var proofInput by remember { mutableStateOf("") }
    var proofBusy by remember { mutableStateOf(false) }
    var relayName by remember { mutableStateOf("") }
    var relayKey by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var address by remember { mutableStateOf("") }
    var lan by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var authRefresh by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()

    DisposableEffect(activity) {
        val lifecycle = (activity as? ComponentActivity)?.lifecycle
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) authRefresh++
        }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer) }
    }

    val auth by produceState<CooDockCloudClient.CloudAuthStatus?>(null, activity, authRefresh) {
        value = readCoo { CooDockCloudClient.authStatus(activity) }.getOrNull()
    }
    val starpostBots by produceState<List<CooDockCloudClient.StarpostBot>>(emptyList(), activity, authRefresh) {
        value = readCoo { CooDockCloudClient.listStarpostBots(activity) }.getOrDefault(emptyList())
    }

    val qrPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) scope.launch {
            val decoded = withContext(Dispatchers.IO) { decodeQrFromUri(activity, uri) }
            val parsed = CooDockCloudClient.parsePairInput(decoded)
            if (parsed != null && decoded != null) {
                pairInput = decoded
                if (cloudName.isBlank() && parsed.botName.isNotBlank()) cloudName = parsed.botName
                onNotice("已识别 Bot ${parsed.botId} 配对二维码")
            } else {
                onNotice("未在图片中识别到星邮 Bot 配对二维码")
            }
        }
    }

    CooPanel("添加 Bot / 设备", colors, onClose) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("cloud" to "云端连接 Bot", "relay" to "中转密钥", "direct" to "手动直连").forEach { (key, label) ->
                val selected = mode == key
                Text(
                    label,
                    Modifier.weight(1f).clip(RoundedCornerShape(10.dp))
                        .background(if (selected) colors.brandSoft else colors.soft)
                        .clickable(role = Role.Button) { mode = key }
                        .padding(vertical = 8.dp, horizontal = 6.dp),
                    color = if (selected) colors.brandInk else colors.muted,
                    fontSize = 12.sp,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        when (mode) {
            "cloud" -> {
                val ready = auth?.ready == true
                Column(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(colors.soft).padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        if (ready) "✓ FFA Hub 阿里云通道已就绪" else "① 先完成 FFA Hub 认证（通过阿里云转接）",
                        color = if (ready) colors.brandInk else colors.text,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        if (ready) {
                            val who = auth?.displayName?.ifBlank { auth?.subject.orEmpty() }.orEmpty()
                            "账号 ${who.ifBlank { "已授权" }} · 连接后自动从信道同步局域网地址，无需手填 IP。"
                        } else {
                            "登录 FFA Hub 后即可经阿里云通道直连电脑 Bot；在同一 Wi-Fi 下自动切入局域网高速直连。"
                        },
                        color = colors.muted,
                        fontSize = 12.sp,
                    )
                    if (!ready) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                onClick = {
                                    activity.startActivity(
                                        Intent(activity, EcosystemAccountActivity::class.java)
                                            .putExtra(EcosystemAccountActivity.EXTRA_MODE, "pair"),
                                    )
                                },
                                enabled = !busy && !proofBusy,
                            ) { Text("登录 FFA Hub") }
                            TextButton(onClick = { showProofBox = !showProofBox }, enabled = !busy && !proofBusy) {
                                Text(if (showProofBox) "收起证明" else "一次性证明")
                            }
                        }
                    } else {
                        TextButton(onClick = { showProofBox = !showProofBox }) {
                            Text(if (showProofBox) "收起证明更换" else "更换阿里云授权证明")
                        }
                    }
                    if (showProofBox) {
                        TextButton(onClick = {
                            runCatching {
                                activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(CooDockCloudClient.proofAuthorizationUrl(activity))))
                            }.onFailure { onNotice("无法打开浏览器") }
                        }) { Text("打开 FFA Hub 生成一次性证明 ↗") }
                        OutlinedTextField(
                            proofInput, { proofInput = it.take(8192) }, Modifier.fillMaxWidth(),
                            label = { Text("粘贴 FFA Hub 一次性证明") }, singleLine = true,
                            visualTransformation = PasswordVisualTransformation(),
                        )
                        Button(
                            onClick = {
                                if (proofBusy) return@Button
                                proofBusy = true
                                scope.launch {
                                    try {
                                        withContext(Dispatchers.IO) { CooDockCloudClient.loginWithProof(activity, proofInput) }
                                        proofInput = ""
                                        showProofBox = false
                                        authRefresh++
                                        onNotice("阿里云通道已授权")
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (e: Exception) {
                                        onNotice(e.message ?: "证明验证失败")
                                    } finally {
                                        proofBusy = false
                                    }
                                }
                            },
                            enabled = !busy && !proofBusy && proofInput.isNotBlank(),
                        ) { Text(if (proofBusy) "验证中…" else "验证并开通阿里云通道") }
                    }
                }

                if (starpostBots.isNotEmpty()) {
                    Text("我的星邮 Bot（点选即连）", color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    starpostBots.forEach { bot ->
                        PanelOption("${bot.name} · Bot ${bot.botId}", colors, enabled = !busy) {
                            onConnectCloud(bot.botId, bot.name)
                        }
                    }
                }

                Text("② 扫 Bot 二维码或输入 Bot 配对码 / Bot ID", color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { qrPicker.launch("image/*") }, enabled = !busy) {
                        Text("从相册识别二维码")
                    }
                    TextButton(onClick = {
                        val clip = (activity.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as? android.content.ClipboardManager)
                            ?.primaryClip?.getItemAt(0)?.coerceToText(activity)?.toString()?.trim().orEmpty()
                        if (clip.isNotEmpty()) pairInput = clip else onNotice("剪贴板为空")
                    }, enabled = !busy) { Text("粘贴") }
                }
                OutlinedTextField(
                    pairInput, { pairInput = it.take(8192) }, Modifier.fillMaxWidth(),
                    label = { Text("starpost://pair?... 配对码 或 Bot ID") }, singleLine = true,
                )
                OutlinedTextField(
                    cloudName, { cloudName = it.take(64) }, Modifier.fillMaxWidth(),
                    label = { Text("显示名称（可选）") }, singleLine = true,
                )
                Button(
                    onClick = { onConnectCloud(pairInput, cloudName) },
                    enabled = !busy && !proofBusy && pairInput.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (busy) "正在经阿里云连接并探测局域网…" else "连接 Bot（自动填充局域网）") }
            }

            "relay" -> {
                Text("输入从电脑 World 取得的 mck_ 中转密钥，无需填写局域网地址。", color = colors.muted, fontSize = 12.sp)
                OutlinedTextField(relayName, { relayName = it }, Modifier.fillMaxWidth(), label = { Text("Bot 名称（可选）") }, singleLine = true)
                OutlinedTextField(
                    relayKey, { relayKey = it }, Modifier.fillMaxWidth(), label = { Text("公网中转密钥 (mck_...)") }, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                )
                Button(
                    onClick = { onSaveRelay(relayName, relayKey) },
                    enabled = !busy && relayKey.trim().startsWith("mck_"),
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (busy) "正在连接…" else "保存中转密钥并切换") }
            }

            else -> {
                Text("高级模式：仅在自建域名或无云端中转时手动填写主机地址与直连密钥。", color = colors.muted, fontSize = 12.sp)
                OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), label = { Text("设备 / Agent 名称") }, singleLine = true)
                OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(), label = { Text("公网 / 域名地址") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
                OutlinedTextField(lan, { lan = it }, Modifier.fillMaxWidth(), label = { Text("局域网地址（可选）") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
                OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth(), label = { Text("接入密钥") }, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                Button(onClick = { onSaveDirect(name, address, lan, token) }, enabled = !busy && address.isNotBlank() && token.isNotBlank()) {
                    Text(if (busy) "正在添加…" else "保存并切换")
                }
            }
        }
    }
}

private data class CooWorldConfig(val id: String, val title: String, val values: JSONObject)

@Composable
private fun WorldConfigEditor(world: CooTabWorld, target: CooTabTarget?, colors: CooV2Colors, actions: CooTabActions) {
    val groups by produceState<List<CooWorldConfig>?>(null, world.id, target) {
        val fallback = listOfNotNull(world.config?.let { CooWorldConfig(world.pageId, "内部配置", it) })
        value = target?.takeIf { it.connection.endpoint.isNotEmpty() }?.let {
            readCoo { it.worldConfigs(world, fallback) }.getOrDefault(fallback)
        }.orEmpty()
    }
    when {
        groups == null -> Text("正在读取内部配置…", color = colors.muted)
        groups.orEmpty().isEmpty() -> Text("无独立配置参数（或见下方主机原始面板）", color = colors.muted)
        target != null -> groups.orEmpty().forEach { group ->
            key(group.id) {
                var saved by remember(group.values) { mutableStateOf(group.values.toString(2)) }
                var draft by remember(group.values) { mutableStateOf(saved) }
                OutlinedTextField(draft, { draft = it }, Modifier.fillMaxWidth(), label = { Text(group.title) },
                    minLines = 3, maxLines = 8, enabled = !actions.busy)
                Button(onClick = {
                    actions.run({ target.saveWorldConfig(group.id, JSONObject(draft)) }) {
                        saved = draft
                        actions.notice("World 配置已保存")
                    }
                }, enabled = !actions.busy && draft != saved) { Text("保存配置") }
            }
        }
    }
}

@Composable
private fun WorldPanel(
    activity: Activity,
    world: CooTabWorld,
    hint: WorldHint?,
    adapted: Boolean,
    colors: CooV2Colors,
    target: CooTabTarget?,
    actions: CooTabActions,
    onClose: () -> Unit,
    onToggle: (Boolean) -> Unit,
    onToggleVisible: (Boolean) -> Unit,
    onRestart: () -> Unit,
    onOpen: () -> Unit,
) {
    val alerts = remember(activity) { WorldAlertSettings(activity) }
    CooPanel(world.name, colors, onClose) {
        Text(world.id, color = colors.muted, fontSize = 12.sp)
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(world.status, Modifier.weight(1f))
            WorldSwitch(world, actions.busy, onToggle)
        }
        if (world.visible != null && world.enabled == true) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("对 Coo 可见（注入提示词与工具）", Modifier.weight(1f), fontSize = 14.sp)
                Switch(world.visible, onToggleVisible, enabled = !actions.busy,
                    modifier = Modifier.semantics { contentDescription = "对 Coo 可见" })
            }
        }
        if (world.lampSummary.isNotBlank()) Text(world.lampSummary, color = colors.muted, fontSize = 13.sp)
        if (hint != null) Text(hint.text, color = colors.textSoft, maxLines = 5, overflow = TextOverflow.Ellipsis)
        OutlinedButton(onClick = onRestart, enabled = !actions.busy && world.enabled == true) { Text("重启 World") }
        HorizontalDivider(color = colors.line)
        WorldConfigEditor(world, target, colors, actions)
        HorizontalDivider(color = colors.line)
        Text("提示显示方式", fontWeight = FontWeight.SemiBold)
        listOf(WorldAlertSettings.ENABLED to "接收通知", WorldAlertSettings.BUBBLE to "桌宠气泡",
            WorldAlertSettings.SHADE to "系统通知栏", WorldAlertSettings.BANNER to "横幅弹出",
            WorldAlertSettings.LOCK to "锁屏显示正文").forEach { (option, label) ->
            var enabled by remember(world.sourceId, option) { mutableStateOf(alerts.get(world.sourceId, option)) }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(label, Modifier.weight(1f), fontSize = 14.sp)
                Switch(enabled, { value -> alerts.set(world.sourceId, option, value); enabled = value },
                    Modifier.semantics { contentDescription = label })
            }
        }
        HorizontalDivider(color = colors.line)
        Text(if (adapted) "已适配面板" else "工具/通道型 World（无独立网页）", color = colors.textSoft)
        if (adapted) PanelOption("打开面板", colors, onClick = onOpen)
    }
}

@Composable
private fun ProviderPanel(
    target: CooTabTarget?,
    initial: JSONObject?,
    colors: CooV2Colors,
    actions: CooTabActions,
    onClose: () -> Unit,
    onChanged: () -> Unit,
) {
    var draft by remember(target) { mutableStateOf<JSONObject?>(null) }
    var version by remember(target) { mutableIntStateOf(0) }
    val providerCatalog by produceState<List<JSONObject>?>(null, target, version) {
        value = target?.let { readCoo { it.host.providers().getJSONArray("providers").rows() }.getOrNull() }
    }
    val model = draft ?: initial
    CooPanel("Provider 设置", colors, onClose) {
        if (target == null || target.connection.endpoint.isEmpty()) {
            Text("请先选择可管理的 Coo 主机", color = colors.muted)
            return@CooPanel
        }
        if (model == null) {
            Text("模型设置暂不可用", color = colors.muted)
            TextButton(onClick = { actions.run({ target.model() }) { draft = it; version++ } }, enabled = !actions.busy) { Text("刷新") }
        } else {
            val provider = model.text("selected_provider", "active_provider")
            val revision = model.text("revision")
            val currentModel = model.text("selected_model", "model")
            val currentEffort = model.text("thinking_effort", "effort").ifBlank { "default" }
            var modelId by remember(provider, revision, currentModel) { mutableStateOf(currentModel) }
            var effort by remember(provider, revision, currentEffort) { mutableStateOf(currentEffort) }
            val providers = model.optJSONArray("providers").rows().mapNotNull { item ->
                item.text("id", "name").takeIf(String::isNotBlank)?.let { id ->
                    id to (id + if (item.has("ready") && !item.optBoolean("ready")) " · 未配置" else "")
                }
            }
            val models = model.optJSONArray("models").rows().mapNotNull { item ->
                item.text("id").takeIf(String::isNotBlank)?.let { it to item.text("name").ifBlank { it } }
            }
            val serverEfforts = model.optJSONArray("efforts")?.let { list ->
                List(list.length()) { list.optString(it) }.filter(String::isNotBlank)
            }.orEmpty()
            val efforts = (serverEfforts + listOf("default", "none", "minimal", "low", "medium", "high", "xhigh", "max"))
                .distinct().map { it to it }
            CooChoice("服务商", provider, providers, !actions.busy) { id ->
                actions.run({ target.model(id) }) { draft = it }
            }
            if (models.isNotEmpty()) CooChoice("选择模型", modelId, models, !actions.busy) { modelId = it }
            OutlinedTextField(modelId, { modelId = it }, Modifier.fillMaxWidth(), label = { Text("模型 ID") }, singleLine = true,
                enabled = !actions.busy)
            if (efforts.isNotEmpty()) CooChoice("思考强度", effort, efforts, !actions.busy) { effort = it }
            Button(onClick = {
                val payload = JSONObject().put("provider", provider).put("model", modelId.trim())
                    .put("effort", effort.ifBlank { "default" }).put("revision", revision)
                actions.run({ target.saveModel(payload) }) { saved ->
                    draft = saved
                    onChanged()
                    actions.notice("模型设置已保存")
                }
            }, enabled = !actions.busy && provider.isNotBlank() && modelId.isNotBlank()) { Text("保存模型设置") }
        }
        if (!providerCatalog.isNullOrEmpty()) {
            HorizontalDivider(color = colors.line)
            Text("主机 Provider", fontWeight = FontWeight.SemiBold)
            providerCatalog.orEmpty().forEach { entry ->
                val name = entry.text("name", "id")
                val entryModel = entry.text("model")
                val active = entry.optBoolean("active")
                val suffix = listOfNotNull(entryModel.takeIf(String::isNotBlank), if (active) "当前激活" else "点击激活").joinToString(" · ")
                if (name.isNotBlank()) PanelOption("$name · $suffix", colors, !actions.busy && !active) {
                    actions.run({ target.activateProvider(name) }) {
                        draft = null
                        version++
                        onChanged()
                        actions.notice("Provider 已激活")
                    }
                }
            }
        }
    }
}

@Composable
private fun CooChoice(
    label: String,
    selected: String,
    options: List<Pair<String, String>>,
    enabled: Boolean,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        val value = options.firstOrNull { it.first == selected }?.second ?: selected.ifEmpty { "请选择" }
        OutlinedButton(onClick = { expanded = true }, enabled = enabled && options.isNotEmpty()) {
            Text("$label · $value  ▾", maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        DropdownMenu(expanded, { expanded = false }) {
            options.forEach { (id, display) ->
                DropdownMenuItem(text = { Text(display) }, onClick = { expanded = false; if (id != selected) onSelect(id) })
            }
        }
    }
}

@Composable
private fun SystemPanel(target: CooTabTarget?, colors: CooV2Colors, actions: CooTabActions, onClose: () -> Unit) {
    var selection by remember(target) { mutableStateOf<String?>(null) }
    var reload by remember(target) { mutableIntStateOf(0) }
    val documents by produceState<List<CooTabPrompt>?>(null, target, reload) {
        value = target?.let { readCoo(it::prompts).getOrNull() }
    }
    val doc = documents?.firstOrNull { it.key == selection }
    CooPanel(doc?.title ?: "System 提示词", colors, onClose) {
        when {
            target == null || target.connection.endpoint.isEmpty() -> Text("请先选择可管理的 Coo 主机", color = colors.muted)
            documents == null -> {
                Text("提示词暂不可用", color = colors.muted)
                TextButton(onClick = { reload++ }) { Text("刷新") }
            }
            documents.orEmpty().isEmpty() -> Text("主机没有返回提示词文档", color = colors.muted)
            doc == null -> documents.orEmpty().forEach { item ->
                val tag = when {
                    !item.editable -> " · 只读"
                    !item.inPrefix -> " · 未挂载"
                    else -> ""
                }
                PanelOption(item.title + tag, colors) { selection = item.key }
            }
            else -> {
                TextButton(onClick = { selection = null }) { Text("‹ 文档列表") }
                Text(doc.key + if (doc.editable) "" else " · 只读", color = colors.muted, fontSize = 12.sp)
                var text by remember(doc) { mutableStateOf(doc.content) }
                OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(), readOnly = !doc.editable,
                    enabled = !actions.busy, minLines = 6, maxLines = 14)
                if (doc.editable) Button(onClick = {
                    val content = text
                    actions.run({ target.savePrompt(doc, content) }) {
                        selection = null
                        reload++
                        actions.notice("提示词已保存")
                    }
                }, enabled = !actions.busy && text != doc.content) { Text("保存提示词") }
            }
        }
    }
}

private class CooTabWorld(data: JSONObject) {
    val id = data.text("id", "world_id")
    val itemId = "world:$id"
    val sourceId = data.text("world_id", "id")
    val pageId = "world:$sourceId"
    val name = data.text("label", "name").ifBlank { id }
    val panelUrl = data.text("panel_url")
    val config = data.optJSONObject("values") ?: data.optJSONObject("config")
    val visible = data.opt("visible") as? Boolean
    val lampSummary = buildList {
        data.optJSONArray("lamps").rows().forEach { lamp ->
            val label = lamp.text("label")
            val detail = lamp.text("hint", "state")
            if (label.isNotBlank()) add(if (detail.isNotBlank()) "$label: $detail" else label)
        }
        if (isEmpty()) {
            data.optJSONArray("badges").rows().forEach { badge ->
                val label = badge.text("label")
                val value = badge.text("value")
                if (label.isNotBlank() && value.isNotBlank()) add("$label: $value")
            }
        }
    }.joinToString(" · ")
    private val state = data.text("state")
    private val runtimeStatus = data.text("status")
    val enabled = data.opt("enabled") as? Boolean ?: when {
        runtimeStatus in listOf("active", "mounted") || state == "online" -> true
        runtimeStatus in listOf("inactive", "unmounted") || state == "offline" -> false
        else -> null
    }
    val online = enabled == true && data.optBoolean("online", true) &&
        state != "offline" && runtimeStatus !in listOf("offline", "unmounted", "inactive", "unavailable")
    val status = when {
        enabled == null -> "状态未读取"
        !enabled -> "已停用"
        online -> "已启用 · 在线"
        else -> "已启用 · 离线"
    }
}

private data class CooTabCatalog(
    val model: JSONObject? = null,
    val worlds: List<CooTabWorld>? = null,
) {
    fun adapted(world: CooTabWorld) = WorldPanelActivity.allowedUrl(world.panelUrl)
}

private data class CooTabPrompt(
    val key: String,
    val title: String,
    val content: String,
    val revision: String,
    val inPrefix: Boolean = true,
) {
    private val tag = "$key $title".lowercase()
    val editable = revision.isNotBlank() && !tag.contains("seed") && !tag.contains("constitution")
}

private class CooTabTarget(private val activity: Activity, val agentId: String) {
    private val settings = Settings(activity).managementSettings()
    val connection = settings.managementConnection()
    val endpoint = settings.endpoint()
    val host = WorldHostClient(settings)

    fun requireCurrent() = check(isCurrent()) { "当前设备已切换" }

    private fun isCurrent() = CooAgentRegistry.activeId(activity) == agentId && host.isCurrent(settings)

    suspend fun catalog(): CooTabCatalog = coroutineScope {
        val model = async { readCoo { model() }.getOrNull() }
        val worlds = async { readCoo { host.worlds().worlds() }.getOrNull() }
        CooTabCatalog(model.await(), worlds.await())
    }

    fun model(provider: String = ""): JSONObject = modelRequest(provider)

    fun saveModel(payload: JSONObject): JSONObject {
        requireCurrent()
        return modelRequest(payload = payload)
    }

    fun activateProvider(name: String) {
        requireCurrent()
        host.activateProvider(name).requireReceipt("Provider 激活未确认")
        check(host.providers().getJSONArray("providers").rows().any {
            it.text("name", "id") == name && it.optBoolean("active")
        }) { "主机尚未回报该 Provider 已激活" }
    }

    fun worldConfigs(world: CooTabWorld, fallback: List<CooWorldConfig>): List<CooWorldConfig> {
        val ids = setOf(world.id.removePrefix("world:"), world.sourceId.removePrefix("world:"))
            .flatMap { listOf(it, it.replace('_', '-'), it.replace('-', '_')) }.toSet()
        val matches = host.configGroups().optJSONArray("groups").rows()
            .map { row -> (row.optJSONObject("group") ?: row) to row.optJSONObject("values") }
            .filter { (group, _) ->
                val gid = group.text("id")
                val owner = group.text("owner")
                ids.any { wid -> gid == "world:$wid" || gid.startsWith("world:$wid:") || owner == "world:$wid" }
            }
        if (matches.isEmpty()) return fallback
        return matches.mapNotNull { (group, values) ->
            val id = group.text("id")
            if (values == null || !group.optBoolean("editable", true) || group.optBoolean("readOnly")) null
            else {
                val schemaTitle = group.optJSONObject("schema")?.text("title", "label").orEmpty()
                val title = schemaTitle.ifBlank { group.text("title", "label", "name").ifBlank { id } }
                CooWorldConfig(id, title, values)
            }
        }
    }

    fun saveWorldConfig(id: String, values: JSONObject) {
        requireCurrent()
        host.saveConfigGroup(id, values).requireReceipt("World 配置保存未确认")
    }

    fun prompts(): List<CooTabPrompt> {
        val docsByKey = host.prompts().optJSONArray("prompts").rows().mapNotNull { item ->
            val key = item.text("key")
            if (key.isBlank()) null else key to CooTabPrompt(
                key = key,
                title = item.text("title").ifBlank { key },
                content = (item.opt("content") as? String).orEmpty(),
                revision = item.text("revision"),
            )
        }.toMap()
        val segments = runCatching { host.promptPrefix().optJSONArray("segments").rows() }.getOrDefault(emptyList())
        if (segments.isEmpty()) return docsByKey.values.toList()
        val seen = mutableSetOf<String>()
        val combined = mutableListOf<CooTabPrompt>()
        segments.forEachIndexed { idx, seg ->
            val srcKey = seg.text("sourceKey")
            val text = (seg.opt("text") as? String).orEmpty()
            val doc = if (srcKey.isNotBlank()) docsByKey[srcKey] else null
            if (doc != null) {
                if (seen.add(doc.key)) combined += doc.copy(inPrefix = true)
            } else if (text.isNotBlank()) {
                val key = srcKey.ifBlank { "prefix:$idx:${seg.text("title").ifBlank { "segment" }}" }
                if (seen.add(key)) {
                    combined += CooTabPrompt(
                        key = key,
                        title = seg.text("title").ifBlank { key },
                        content = text.trim(),
                        revision = "",
                        inPrefix = true,
                    )
                }
            }
        }
        docsByKey.values.forEach { doc ->
            if (seen.add(doc.key)) combined += doc.copy(inPrefix = false)
        }
        return combined
    }

    fun savePrompt(doc: CooTabPrompt, content: String) {
        requireCurrent()
        check(doc.editable) { "此提示词文档为只读" }
        host.savePrompt(doc.key, content, doc.revision).requireReceipt("提示词保存未确认")
        runCatching { host.reloadPromptPrefix() }
    }

    fun setEnabled(world: CooTabWorld, enabled: Boolean): List<CooTabWorld> {
        requireCurrent()
        host.enabled(world.id, enabled).requireReceipt("World 启停未确认")
        val observed = host.worlds().worlds()
        check(observed.firstOrNull { it.id == world.id }?.enabled == enabled) { "主机尚未回报所选 World 状态" }
        if (isCurrent()) settings.setWorldEnabled(world.id, enabled)
        return observed
    }

    fun setVisible(world: CooTabWorld, visible: Boolean): List<CooTabWorld> {
        requireCurrent()
        host.visible(world.id, visible).requireReceipt("World 可见性未确认")
        val observed = host.worlds().worlds()
        check(observed.firstOrNull { it.id == world.id }?.visible == visible) { "主机尚未回报所选 World 可见性" }
        return observed
    }

    fun restart(world: CooTabWorld) {
        val deployment = if (host.local()) "" else host.lifecycle().let { lifecycle ->
            lifecycle.text("deployment").also { check(it.isNotBlank() && lifecycle.optBoolean("ready")) { "主机尚未就绪" } }
        }
        requireCurrent()
        check(host.restartWorld(world.id, deployment).optBoolean("ok")) { "World 重启未确认" }
    }

    private fun modelRequest(provider: String = "", payload: JSONObject? = null): JSONObject {
        val query = if (provider.isEmpty()) "" else "?provider=${Uri.encode(provider)}"
        if (connection.cloudDock) {
            val data = CooDockCloudClient.requestJson(
                activity,
                connection,
                if (payload == null) "GET" else "POST",
                "/v1/model$query",
                payload,
            )
            data.requireReceipt("模型设置未确认")
            return data
        }
        val request = CooHttp.open(connection, "/v1/model$query")
        try {
            request.connectTimeout = 5000
            request.readTimeout = 30000
            request.setRequestProperty("Authorization", "Bearer ${connection.token()}")
            if (payload != null) {
                request.requestMethod = "POST"
                request.doOutput = true
                request.setRequestProperty("Content-Type", "application/json")
                request.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            }
            val status = request.responseCode
            val ok = status in 200..299
            val data = (if (ok) request.inputStream else request.errorStream)?.bufferedReader(Charsets.UTF_8)
                ?.use { reader -> reader.readText() }?.let { body -> runCatching { JSONObject(body) }.getOrNull() }
            check(ok && data != null) { data?.text("error")?.ifBlank { null } ?: "模型接口返回 HTTP $status" }
            data.requireReceipt("模型设置未确认")
            return data
        } finally {
            request.disconnect()
        }
    }
}

private suspend fun <T> readCoo(work: () -> T): Result<T> = withContext(Dispatchers.IO) {
    try {
        Result.success(work())
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        Result.failure(failure)
    }
}

private fun JSONArray?.rows(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull(::optJSONObject)

private fun JSONObject.text(vararg keys: String): String = keys.firstNotNullOfOrNull { key ->
    (opt(key) as? String)?.takeIf(String::isNotBlank)
}.orEmpty()

private fun JSONObject.requireReceipt(message: String) {
    check(optBoolean("ok", true) && text("error").isEmpty()) { text("error").ifBlank { message } }
}

private fun JSONObject.worlds() = getJSONArray("worlds").rows().map(::CooTabWorld).filter { it.id.isNotBlank() }

private fun JSONObject.modelSummary(): String = listOf(text("selected_provider", "active_provider"),
    text("selected_model", "model"), text("thinking_effort", "effort")).filter(String::isNotBlank)
    .joinToString(" · ").ifBlank { "尚未选择模型" }
