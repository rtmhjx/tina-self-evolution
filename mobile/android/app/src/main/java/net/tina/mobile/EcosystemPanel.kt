package net.tina.mobile

import android.app.Activity
import android.view.View
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors
import java.util.function.Consumer

class EcosystemPanel(private val activity: Activity, private val open: Consumer<String>) : AutoCloseable {
    private data class Service(val id: String, val title: String, val subtitle: String, val mark: String)
    private data class Connections(
        val saved: Int = 0,
        val connected: Set<String> = emptySet(),
        val independent: Boolean? = null,
        val accountName: String = "",
        val hostSubject: String = "",
        val hostExpired: Boolean = false,
    )

    private val services = listOf(
        Service("starpost", "星邮", "消息、朋友与远方的来信", "星"),
        Service("flower-town", "花语乡", "你和 Bot 共同生活的小镇", "花"),
        Service("bottle", "漂流瓶", "在海边捞信，写一封回信", "瓶"),
    )
    private val io = Executors.newSingleThreadExecutor()
    private val lifecycle = (activity as? LifecycleOwner)?.lifecycle
    private val observer = LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_RESUME) updateConnections()
    }
    private var disposed = false
    private var connections by mutableStateOf(Connections())
    private var syncStatus by mutableStateOf("待同步")
    private var receiving by mutableStateOf(false)

    val view: View = ComposeView(activity).apply {
        setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
        setContent { CooExpressiveTheme { Overview() } }
    }

    init {
        refresh()
        lifecycle?.addObserver(observer)
    }

    @Composable
    private fun Overview() {
        val colors = CooAppearance.v2Colors(activity)
        val compact = CooAppearance.isCompact(activity)
        val gap = if (compact) 8.dp else 12.dp
        val count = connections.saved
        val connected = connections.connected.size
        val scope = when (connections.independent) {
            true -> "独立"
            false -> "跟随宿主"
            null -> "读取中"
        }
        Column(
            Modifier.fillMaxSize().background(colors.bg).verticalScroll(rememberScrollState())
                .padding(horizontal = 2.dp, vertical = gap),
            verticalArrangement = Arrangement.spacedBy(gap),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(connections.accountName.takeIf { it.isNotBlank() }?.let { "你好，$it" } ?: "世界总览",
                    color = colors.text, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Text("每个身份独立，每次授权可查可撤", color = colors.muted, fontSize = 12.sp)
            }
            Surface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(23.dp),
                color = colors.surface, border = BorderStroke(1.dp, colors.line)) {
                Column(Modifier.padding(if (compact) 12.dp else 16.dp), verticalArrangement = Arrangement.spacedBy(gap)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(Modifier.size(44.dp).background(colors.brand, RoundedCornerShape(12.dp)), contentAlignment = Alignment.Center) {
                            Text(if (connections.accountName.isBlank()) "C" else connections.accountName.take(1),
                                color = colors.accent, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                        }
                        Column(Modifier.weight(1f)) {
                            Text(connections.accountName.ifBlank { "服务身份" }, color = colors.text,
                                fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (connections.hostSubject.isNotEmpty()) {
                                Text(connections.hostSubject, color = colors.muted, fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            } else {
                                Text(if (count == 0) "登录后可恢复服务会话" else "此设备已保存 $count 个会话",
                                    color = colors.muted, fontSize = 12.sp)
                            }
                        }
                        val verified = connections.hostSubject.isNotEmpty()
                        if (connections.hostExpired) StatusPill("宿主身份已过期", colors.warnSoft, colors.warn)
                        else StatusPill(
                            if (verified) "已验证" else if (connected > 0) "$connected 项已连接" else "未登录",
                            if (verified || connected > 0) colors.okSoft else colors.soft,
                            if (verified || connected > 0) colors.ok else colors.muted,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { open.accept("ecosystem_accounts") }, modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp), border = BorderStroke(1.dp, colors.line),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.text)) { Text("账号与安全") }
                        Button(
                            onClick = { open.accept(if (connections.hostSubject.isEmpty()) "ecosystem_accounts_pair" else "ecosystem_accounts_login") },
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = colors.brand, contentColor = colors.onBrand),
                        ) { Text(if (connections.hostSubject.isEmpty()) "登录 / 配对" else "切换登录") }
                    }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                Metric(services.size.toString(), "关联服务", colors, gap)
                Metric(count.toString(), "已保存会话", colors, gap)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                Metric(scope, "服务空间", colors, gap)
                Metric(if (receiving) "同步中" else syncStatus, "同步状态", colors, gap)
            }
            Text("关联服务", Modifier.padding(top = 4.dp), color = colors.text, fontSize = 16.sp, fontWeight = FontWeight.Bold)
            services.forEach { service -> ServiceDoor(service, service.id in connections.connected, colors, gap) }
            FilledTonalButton(onClick = ::refresh, enabled = !receiving, modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.filledTonalButtonColors(containerColor = colors.brandSoft, contentColor = colors.brandInk)) {
                Text(if (receiving) "正在同步…" else "从 Coo 同步连接")
            }
            TextButton(onClick = { open.accept("worlds") }, modifier = Modifier.align(Alignment.CenterHorizontally)) {
                Text("查看已装载 World 与插座 →", color = colors.brand)
            }
        }
    }

    @Composable
    private fun RowScope.Metric(value: String, label: String, colors: CooV2Colors, gap: Dp) {
        Surface(Modifier.weight(1f), shape = RoundedCornerShape(18.dp), color = colors.surface,
            border = BorderStroke(1.dp, colors.line)) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = gap), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(value, color = colors.text, fontFamily = FontFamily.Monospace, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text(label, color = colors.muted, fontSize = 12.sp)
            }
        }
    }

    @Composable
    private fun ServiceDoor(service: Service, connected: Boolean, colors: CooV2Colors, gap: Dp) {
        val (badge, ink) = when (service.id) {
            "starpost" -> colors.brandSoft to colors.brandInk
            "flower-town" -> colors.okSoft to colors.ok
            else -> colors.warnSoft to colors.warn
        }
        Surface(onClick = { open.accept(service.id) }, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(18.dp),
            color = colors.surface, border = BorderStroke(1.dp, colors.line)) {
            Row(Modifier.padding(horizontal = 12.dp, vertical = gap), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.size(38.dp).background(badge, RoundedCornerShape(12.dp)), contentAlignment = Alignment.Center) {
                    Text(service.mark, color = ink, fontWeight = FontWeight.Bold)
                }
                Column(Modifier.weight(1f)) {
                    Text(service.title, color = colors.text, fontWeight = FontWeight.Bold)
                    Text(service.subtitle, color = colors.muted, fontSize = 12.sp)
                }
                StatusPill(if (connected) "已连接" else "待登录",
                    if (connected) colors.okSoft else colors.soft, if (connected) colors.ok else colors.muted)
            }
        }
    }

    @Composable
    private fun StatusPill(label: String, fill: Color, ink: Color) {
        Text(label, Modifier.background(fill, CircleShape).padding(horizontal = 8.dp, vertical = 4.dp),
            color = ink, fontSize = 11.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }

    private fun readConnections(sessions: EcosystemSessions): Connections {
        val host = sessions.hostIdentity()
        val saved = services.mapNotNull { service -> sessions.session(service.id)?.let { service.id to it } }
        val now = System.currentTimeMillis()
        val connected = saved.filter { (_, session) -> session.optLong("expiresAt", Long.MAX_VALUE) > now }
        val hostName = host?.optString("displayName").orEmpty()
        val serviceName = connected.mapNotNull { (_, session) ->
            session.optString("displayName").ifBlank { session.optString("nickname") }.takeIf { it.isNotBlank() }
        }.distinct().singleOrNull().orEmpty()
        return Connections(saved.size, connected.map { it.first }.toSet(), sessions.isIndependent(),
            hostName.ifBlank { serviceName }, host?.optString("subject").orEmpty(), host == null && sessions.hostIdentityState() == "expired")
    }

    private fun updateConnections() {
        if (disposed) return
        io.execute {
            val local = readConnections(EcosystemSessions(activity))
            activity.runOnUiThread { if (!disposed) connections = local }
        }
    }

    fun refresh() {
        if (disposed || receiving) return
        receiving = true
        io.execute {
            val sessions = EcosystemSessions(activity)
            val local = readConnections(sessions)
            activity.runOnUiThread { if (!disposed) connections = local }
            val settings = Settings(activity)
            val status = if (settings.endpoint().isEmpty()) "待连接" else try {
                sessions.refresh(settings)
                "已同步"
            } catch (_: Exception) {
                "同步失败"
            }
            val latest = readConnections(EcosystemSessions(activity))
            activity.runOnUiThread {
                if (!disposed) {
                    connections = latest
                    syncStatus = status
                    receiving = false
                }
            }
        }
    }

    override fun close() {
        disposed = true
        lifecycle?.removeObserver(observer)
        io.shutdownNow()
    }
}
