package net.tina.mobile

import android.app.Activity
import android.content.Intent
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ViewModelProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import net.tina.mobile.starpost.*
import java.util.function.Consumer

class CooHostBridge(
    val activity: Activity,
    val runtimeStatus: () -> String,
    val openFeature: (String) -> Unit,
) {
    internal data class Conversation(val name: String, val online: Boolean, val message: String, val at: String)

    internal fun conversation(status: String): Conversation {
        val active = CooAgentRegistry.activeId(activity)
        val agent = CooAgentRegistry.list(activity, status).firstOrNull { it.id == active }
        val latest = LocalStore.get(activity).messages(Settings(activity).endpoint(), 1).firstOrNull()
        return Conversation(agent?.name ?: "Coo 主机", agent?.online == true, latest?.text.orEmpty(), latest?.createdAt.orEmpty())
    }

    fun isPinnedInConversations() = CooAgentRegistry.isPinnedInConversations(activity)
    fun setPinnedInConversations(pinned: Boolean) = CooAgentRegistry.setPinnedInConversations(activity, pinned)

    internal fun openAccount(mode: String) {
        activity.startActivity(Intent(activity, EcosystemAccountActivity::class.java)
            .putExtra(EcosystemAccountActivity.EXTRA_MODE, mode))
    }
}

object CooUnifiedShell {
    @JvmStatic
    fun createView(activity: ComponentActivity, runtimeStatus: () -> String, openFeature: Consumer<String>): View {
        val client = ViewModelProvider(activity)[StarpostClient::class.java]
        client.unifiedShell = true
        val host = CooHostBridge(activity, runtimeStatus, openFeature::accept)
        activity.enableEdgeToEdge()
        return ComposeView(activity).apply {
            setContent {
                DisposableEffect(client, activity) {
                    client.ownerNavigator = { server, human, bot, current ->
                        OwnerConversationBridge.open(activity, server, human, bot) { current() }
                    }
                    val observer = LifecycleEventObserver { _, event ->
                        when (event) {
                            Lifecycle.Event.ON_START -> client.foreground(true)
                            Lifecycle.Event.ON_STOP -> client.foreground(false)
                            Lifecycle.Event.ON_RESUME -> client.reloadHostSession()
                            else -> Unit
                        }
                    }
                    activity.lifecycle.addObserver(observer)
                    onDispose {
                        activity.lifecycle.removeObserver(observer)
                        client.foreground(false)
                        client.ownerNavigator = null
                    }
                }
                LaunchedEffect(client, activity) { observeStarpostAlerts(activity, client) }
                val state by client.state.collectAsState()
                StarpostTheme(state.theme, state.dynamicColor) { StarpostApp(client, state, host) }
            }
        }
    }
}

@Composable
internal fun CooMeAvatar(state: ClientState, onClick: () -> Unit) {
    Box(Modifier.size(42.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onClick)
        .semantics { contentDescription = "我的" }, contentAlignment = Alignment.Center) {
        CompositionLocalProvider(LocalAvatarProfile provides null) {
            val account = state.account
            Avatar(account.str("nickname").ifBlank { "我" }, modifier = Modifier.size(34.dp),
                avatarId = account.str("humanId"), avatarVersion = account.str("avatarVersion"))
        }
    }
}

@Composable
internal fun CooMeScreen(host: CooHostBridge, ui: UiActions, state: ClientState) {
    val sessions = remember(host) { EcosystemSessions(host.activity) }
    var resumed by remember { mutableIntStateOf(0) }
    DisposableEffect(host.activity) {
        val lifecycle = (host.activity as? ComponentActivity)?.lifecycle
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) resumed++ }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer) }
    }
    var identity by remember { mutableStateOf("none") }
    var identityName by remember { mutableStateOf("") }
    var identitySubject by remember { mutableStateOf("") }
    LaunchedEffect(host, resumed) {
        val (currentIdentity, hostJson) = withContext(Dispatchers.IO) {
            sessions.hostIdentityState() to sessions.hostIdentity()
        }
        identity = currentIdentity
        identityName = hostJson?.optString("displayName")?.trim().orEmpty()
        identitySubject = hostJson?.optString("subject")?.trim().orEmpty()
    }
    ContentList(ui) {
        if (state.starpostAvailable) StarpostAccountSettings(ui, state, unified = true)
        else CooStarpostLoginCard(state)

        SettingsGroup("FFA Hub 身份与安全") {
            val colors = MaterialTheme.colorScheme
            val (statusLabel, pillBg, pillInk) = when (identity) {
                "active" -> Triple("已验证", colors.secondaryContainer, colors.onSecondaryContainer)
                "expired" -> Triple("宿主身份已过期", colors.tertiaryContainer, colors.onTertiaryContainer)
                else -> Triple("未登录", colors.surfaceContainer, colors.onSurfaceVariant)
            }
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val verified = identity == "active"
                Box(
                    Modifier.size(36.dp)
                        .background(if (verified) colors.primary else colors.primaryContainer, RoundedCornerShape(11.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        if (identityName.isBlank()) "F" else identityName.take(1),
                        color = if (verified) colors.onPrimary else colors.onPrimaryContainer,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        identityName.ifBlank { if (verified) "FFA 主体" else "FFA Hub 宿主身份" },
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Bold,
                        color = colors.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        if (identitySubject.isNotEmpty()) identitySubject
                        else if (identity == "expired") "宿主身份已过期，请重新配对或登录"
                        else "尚未登录宿主账号",
                        fontFamily = if (identitySubject.isNotEmpty()) FontFamily.Monospace else FontFamily.Default,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                FfaStatusPill(statusLabel, pillBg, pillInk)
            }
            HorizontalDivider(color = colors.surfaceContainer)
            SettingsItem("安全与账号") { host.openAccount("security") }
            SettingsItem("统一登录") { host.openAccount("login") }
            SettingsItem("设备配对") { host.openAccount("pair") }
        }
        SettingsGroup("Coo 主机") {
            SettingsItem("连接与智能路由") { host.openFeature("settings") }
            SettingsItem("领取测试密钥") { host.openFeature("htina_claim") }
        }
        SettingsGroup("个性化与帮助") {
            SettingsItem("外观与气泡主题") { host.openFeature("appearance") }
            SettingsItem("新来源默认通知规则") { host.openFeature("notifications") }
            SettingsItem("使用指南") { host.openFeature("handbook") }
            SettingsItem("诊断日志") { host.openFeature("diagnostics") }
        }
    }
}

@Composable
private fun FfaStatusPill(label: String, bg: Color, ink: Color, dot: Color = ink) {
    Row(
        Modifier.heightIn(min = 22.dp).background(bg, CircleShape).padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(Modifier.size(5.dp).background(dot, CircleShape))
        Text(label, color = ink, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

@Composable
internal fun CooStarpostLoginCard(state: ClientState) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(23.dp),
        color = colors.surfaceContainerLowest,
        border = BorderStroke(1.dp, colors.surfaceContainer),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Box(
                    Modifier.size(42.dp).background(colors.primary, RoundedCornerShape(13.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("F", color = colors.onPrimary, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold)
                    Spacer(Modifier.align(Alignment.BottomCenter).padding(bottom = 5.dp).size(18.dp, 3.5.dp)
                        .background(colors.secondaryContainer.copy(alpha = 0.85f), CircleShape))
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        "尚未完成 FFA Hub 认证",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold,
                        color = colors.onSurface,
                    )
                    Text(
                        "FFA HUB · ONE IDENTITY",
                        color = colors.onSurfaceVariant,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = 0.8.sp,
                    )
                }
                FfaStatusPill(
                    if (state.starting || state.working) "连接中" else "待认证",
                    if (state.starting || state.working) colors.primaryContainer else colors.tertiaryContainer,
                    if (state.starting || state.working) colors.onPrimaryContainer else colors.onTertiaryContainer,
                )
            }
            Text(
                if (state.starting) "正在连接 FFA Hub 会话…"
                else "完成 FFA Hub 认证并授权后，即可使用社交消息、联系人与社区功能。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
                lineHeight = 19.sp,
            )
            if (state.error.isNotEmpty()) {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                    color = colors.errorContainer,
                ) {
                    Text(
                        state.error,
                        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        color = colors.onErrorContainer,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            Button(
                onClick = { requestFfaHubAuthentication(context) },
                enabled = !state.working,
                modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
                shape = RoundedCornerShape(14.dp),
            ) {
                Text(if (state.working) "正在连接…" else "前往 FFA Hub 认证", fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
internal fun CooWorldShortcuts(host: CooHostBridge) {
    SettingsGroup("世界入口") {
        SettingsItem("花语乡") { ServiceFrontends.open(host.activity, "flower-town") }
        SettingsItem("漂流瓶 · 独立站") { ServiceFrontends.open(host.activity, "bottle") }
        SettingsItem("公网 World") { host.openFeature("public_worlds") }
        SettingsItem("世界聊天") { host.openFeature("world_chat") }
        SettingsItem("重要对话") { host.openFeature("important_chat") }
    }
}

@Composable
internal fun rememberCooConversation(host: CooHostBridge): CooHostBridge.Conversation? {
    val runtime = remember(host) { MobileRuntime.get(host.activity) }
    var status by remember(host) { mutableStateOf(host.runtimeStatus()) }
    var revision by remember(runtime) { mutableIntStateOf(0) }
    var generation by remember(runtime) { mutableLongStateOf(runtime.generation()) }
    DisposableEffect(runtime) {
        val observer = object : MobileRuntime.Observer {
            override fun onStatus(text: String, recordsChanged: Boolean) {
                status = text
                generation = runtime.generation()
                if (recordsChanged) revision++
            }
        }
        runtime.addObserver(observer)
        onDispose { runtime.removeObserver(observer) }
    }
    val conversation by produceState<CooHostBridge.Conversation?>(null, host, status, generation, revision) {
        value = withContext(Dispatchers.IO) { host.conversation(status) }
    }
    return conversation
}

@Composable
internal fun CooConversationCard(
    host: CooHostBridge, conversation: CooHostBridge.Conversation?, pinned: Boolean, setPinned: (Boolean) -> Unit,
) {
    Surface(onClick = { host.openFeature("chat") }, modifier = Modifier.fillMaxWidth(), shape = MaterialTheme.shapes.large,
        color = if (pinned) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainerLow) {
        Row(Modifier.padding(start = 16.dp, top = 12.dp, bottom = 12.dp, end = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Glyph("bot", modifier = Modifier.size(26.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(if (pinned) "置顶 · Coo 主对话" else "Coo 主对话", style = MaterialTheme.typography.titleMedium)
                if (conversation != null) {
                    val status = if (conversation.online) "在线" else "离线"
                    Text(listOf(conversation.name, status, time(conversation.at)).filter(String::isNotBlank).joinToString(" · "),
                        style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (conversation.message.isNotBlank()) {
                        Text(conversation.message, style = MaterialTheme.typography.bodySmall,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            TextButton(onClick = { setPinned(!pinned) }) { Text(if (pinned) "取消置顶" else "置顶") }
        }
    }
}
