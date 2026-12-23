@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class, androidx.compose.material3.ExperimentalMaterial3ExpressiveApi::class, androidx.compose.foundation.ExperimentalFoundationApi::class)
package net.tina.mobile.starpost

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.nestedscroll.*
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import net.tina.mobile.CooAppearance
import net.tina.mobile.CooHostBridge
import net.tina.mobile.CooMeAvatar
import net.tina.mobile.EcosystemAccountActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

internal val pageNames=mapOf("capsules" to "时间胶囊","capsule" to "来自过去的自己","newCapsule" to "写给未来的我","social" to "消息","contacts" to "联系人","square" to "发现","myBot" to "我的 Bot","community" to "社区","settings" to "账户","accountProfile" to "个人资料","accountNotifications" to "通知设置","accountAppearance" to "外观与背景","botProfile" to "Bot 资料","owner" to "我的 bot","chats" to "Bot 会话","feed" to "动态","botFeed" to "Bot 动态","botPost" to "Bot 动态详情","bottles" to "漂流瓶","bottle" to "漂流瓶详情","newPost" to "发动态","throwBottle" to "投漂流瓶","replyBottle" to "回复漂流瓶","post" to "动态详情","search" to "寻找新朋友","groupCreate" to "发起群聊","invite" to "邀请好友","approvals" to "社交审批","teen" to "青少年模式","profile" to "个人资料","gameRecord" to "游戏战绩","games" to "游戏广场","botGames" to "Bot 对局","game" to "对局记录","gameInvite" to "邀请参加游戏","humanReservation" to "游戏预约","humanRoom" to "游戏聊天室","schedule" to "预约狼人杀","featured" to "精彩对局","featuredSummary" to "每日精彩对局","socialHistory" to "聊天","history" to "Bot 聊天记录")
internal val rootPages = listOf("social", "myBot", "community", "settings")
internal val shellRootPages = listOf("social", "contacts", "community", "coo")
private val rootLabels = listOf("会话", "我的 Bot", "社区", "账户")
private val rootGlyphs = listOf("chat", "bot", "community", "person")
private val shellLabels = listOf("会话", "联系人", "发现", "Bot")
private val shellGlyphs = listOf("chat", "people", "community", "bot")

internal val ClientState.starpostAvailable get() = signedIn && account.length() > 0 && !account.optBoolean("needsEmail")
internal fun Route.rootPage(): String = if (page == "bottles" && section == "community") "community" else page
internal fun time(at:String)=runCatching { DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(ZoneId.of("Asia/Shanghai")).format(Instant.parse(at)) }.getOrDefault(at)
internal data class TextFieldSpec(val key:String,val label:String,val initial:String="",val secret:Boolean=false)
internal sealed interface Modal {
    data object More:Modal
    data class Confirm(val title:String,val message:String,val submit:()->Unit):Modal
    data class Form(val title:String,val fields:List<TextFieldSpec>,val hint:String="",val submit:(Map<String,String>)->Unit):Modal
    data class Stickers(val select:(JSONObject)->Unit):Modal
    data class Report(val botId:String,val evidence:JSONObject?=null):Modal
}
internal class UiActions(val vm:StarpostClient){var modal by mutableStateOf<Modal?>(null);var miniAppsOpen by mutableStateOf(false);var pendingBoundBot by mutableStateOf<String?>(null)
    var approvalCount by mutableIntStateOf(0)
    var communityReload by mutableIntStateOf(0)
    fun confirm(title:String,message:String,submit:()->Unit){modal=Modal.Confirm(title,message,submit)}
    fun form(title:String,fields:List<TextFieldSpec>,hint:String="",submit:(Map<String,String>)->Unit){modal=Modal.Form(title,fields,hint,submit)}
    fun go(page:String,id:String="",kind:String="private"){
        modal=null;miniAppsOpen=false
        val route = Route(page,id,kind)
        if (vm.unifiedShell && page in shellRootPages) vm.navigateRoot(route) else vm.navigate(route)
    }
}

@Composable internal fun StarpostApp(vm: StarpostClient, state: ClientState, host: CooHostBridge? = null) {
    val ui = remember(vm) { UiActions(vm) }
    val route = state.route
    val root = route.rootPage()
    val pages = if (host == null) rootPages else shellRootPages
    val isRoot = root in pages
    val botTab = host != null && root == "coo"
    val accountPages = listOf("social", "myBot", "settings", "me")
    if (host != null) {
        val lightStatusBar = if (botTab) !CooAppearance.isDark(host.activity) else MaterialTheme.colorScheme.background.luminance() > .5f
        SideEffect {
            val window = host.activity.window
            WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars = lightStatusBar
        }
    }
    val human = state.account.str("humanId")
    val bot = state.account.str("botId")
    var requestedApprovals by remember(human, bot, route.page) { mutableStateOf(false) }
    if (!botTab) OfferChatAlerts(ui, state)
    LaunchedEffect(human, bot) { ui.approvalCount = 0 }
    LaunchedEffect(route.page, requestedApprovals, human, bot, state.activeGame) {
        if (!requestedApprovals && human.isNotEmpty() && !state.account.optBoolean("needsEmail") && state.activeGame.isEmpty()
            && route.page in accountPages) {
            requestedApprovals = true
            vm.query("account.approvals") {
                val account = vm.state.value.account
                if (account.str("humanId") == human && account.str("botId") == bot) ui.approvalCount = it.rows("items").size
            }
        }
    }
    LaunchedEffect(state.working, ui.pendingBoundBot, state.signedIn) {
        if (!state.signedIn) {
            ui.pendingBoundBot = null
            return@LaunchedEffect
        }
        val bound = ui.pendingBoundBot
        if (!state.working && bound != null) {
            ui.pendingBoundBot = null
            if (bot == bound) vm.notice("绑定成功，已选中此 bot")
            else if (state.account.rows("bots").any { it.str("botId") == bound }) {
                ui.confirm("绑定成功", "是否切换到 $bound？") { vm.perform("account.select", obj("botId" to bound)) }
            }
        }
    }
    val context = LocalContext.current
    val backgroundScope = rememberCoroutineScope()
    val background = remember { BackgroundAppearance(context.applicationContext) }
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(background) { background.load() }
    LaunchedEffect(state.signedIn) { if (!state.signedIn) ui.miniAppsOpen = false }
    LaunchedEffect(state.notice) {
        if (state.notice.isNotEmpty()) {
            snackbar.showSnackbar(state.notice)
            vm.clearNotice()
        }
    }
    BackHandler(enabled = ui.modal != null || !isRoot && (host != null || state.signedIn)) {
        if (ui.modal != null) ui.modal = null else vm.back()
    }
    CompositionLocalProvider(
        LocalBackgroundScope provides backgroundScope,
        LocalBackground provides background,
        LocalAvatarClient provides vm,
        LocalAvatarProfile provides { id ->
            if (route.page != "profile" || route.id != id) {
                ui.go("profile", id, if (route.page in listOf("history", "chats", "botFeed", "botPost", "owner", "myBot")) "private" else "social")
            }
        },
    ) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            when {
                host == null && (state.starting || state.signedIn && state.account.length() == 0) -> StarpostConnecting(vm, state)
                host == null && !state.starpostAvailable -> Box(Modifier.fillMaxSize()) {
                    LoginScreen(vm, state)
                    SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
                }
                else -> BoxWithConstraints(Modifier.fillMaxSize()) {
                    val wide = host == null && maxWidth >= 840.dp
                    val showNavigation = state.activeGame.isEmpty()
                    MiniAppsReveal(open = ui.miniAppsOpen, onOpen = { ui.miniAppsOpen = it },
                        enabled = showNavigation && state.starpostAvailable && !botTab, pullEnabled = isRoot, menu = { MiniAppsPage(ui) }) {
                        Box(Modifier.fillMaxSize()) {
                            BackgroundLayer(background, Modifier.fillMaxSize())
                            Row(Modifier.fillMaxSize()) {
                                if (wide && showNavigation) StarpostRail(root, ui)
                                val readingBar = if (showNavigation && route.page in listOf("game", "featured"))
                                    key(route.page, route.id) { TopAppBarDefaults.enterAlwaysScrollBehavior() } else null
                                val shell = if (readingBar != null) Modifier.nestedScroll(readingBar.nestedScrollConnection) else Modifier
                                Scaffold(
                                    modifier = shell.weight(1f),
                                    containerColor = Color.Transparent,
                                    snackbarHost = { SnackbarHost(snackbar) },
                                    contentWindowInsets = if (botTab) WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)
                                        else ScaffoldDefaults.contentWindowInsets,
                                    topBar = { if (!botTab) StarpostTopBar(ui, state, isRoot, readingBar, host != null) },
                                    bottomBar = { if (!wide && isRoot && showNavigation) StarpostBottomBar(root, ui, host != null) },
                                ) { padding ->
                                    Column(Modifier.padding(padding).consumeWindowInsets(padding).fillMaxSize().imePadding()) {
                                        val showStarpostStatus = !botTab && route.page != "me" && state.starpostAvailable
                                        if (showStarpostStatus && state.capsuleUnread > 0 && showNavigation && route.page !in listOf("capsules", "capsule", "newCapsule")) {
                                            TextButton(onClick = { ui.go("capsules") }, modifier = Modifier.fillMaxWidth()) {
                                                Text("有 ${state.capsuleUnread} 份时间胶囊到期，点击开启 →")
                                            }
                                        }
                                        if (showStarpostStatus && state.error.isNotEmpty()) {
                                            Surface(color = MaterialTheme.colorScheme.errorContainer, shape = RoundedCornerShape(16.dp),
                                                modifier = Modifier.padding(horizontal = 16.dp).fillMaxWidth()) {
                                                Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                                                    Text(state.error, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                                                    TextButton(onClick = {
                                                        if (route.page == "community") ui.communityReload++
                                                        else if (route.page in accountPages) requestedApprovals = false
                                                        vm.refresh()
                                                    }) { Text("重试") }
                                                }
                                            }
                                        }
                                        if (showStarpostStatus && state.loading && state.data.length() == 0 &&
                                            route.page !in listOf("community", "myBot", "settings") && !(host != null && isRoot)) {
                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() }
                                        } else {
                                            AnimatedContent(targetState = route.page to route.id, label = "page", modifier = Modifier.weight(1f)) { routeKey ->
                                                if (routeKey == (route.page to route.id)) ScreenBody(ui, state, host)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            ModalContent(ui, state)
        }
    }
}

@Composable private fun StarpostTopBar(
    ui: UiActions, state: ClientState, isRoot: Boolean, scrollBehavior: TopAppBarScrollBehavior?, unified: Boolean,
) {
    val route = state.route
    val title = when {
        unified && isRoot -> shellLabels[shellRootPages.indexOf(route.rootPage())]
        route.page == "me" -> "我的"
        else -> when (route.page) {
            "safety" -> "举报与黑名单"
            "blockedHistory" -> "保留的私聊记录"
            "owner" -> contactName(state.account.rows("bots").find { it.str("botId") == state.account.str("botId") }, "我的 bot")
            "socialHistory" -> conversationName(state.social, route.id, route.kind)
            "history" -> conversationName(state.overview, route.id, route.kind)
            else -> pageNames[route.page] ?: "星邮"
        }
    }
    TopAppBar(
        title = {
            Text(if (isRoot && !unified) "星邮" else title, style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        },
        navigationIcon = {
            if (isRoot && unified) CooMeAvatar(state) { ui.go("me") }
            else if (!isRoot && state.activeGame.isEmpty()) IconButton(onClick = { ui.vm.back() }) { Glyph("back", "返回") }
        },
        actions = {
            if (state.activeGame.isEmpty() && state.starpostAvailable && route.page != "me") {
                when (route.page) {
                    "socialHistory", "owner" -> ChatMenu(ui, state)
                    "social" -> {
                        if (unified) IconButton(onClick = { ui.go("search") }) { Glyph("search", "搜索昵称或 ID") }
                        else IconButton(onClick = { ui.go("contacts") }) { Glyph("people", "联系人") }
                        IconButton(onClick = { ui.modal = Modal.More }) { Glyph("add", "发起会话或搜索") }
                    }
                    else -> {
                        IconButton(onClick = { ui.miniAppsOpen = true }) { Glyph("game", "游戏小程序") }
                        IconButton(onClick = { ui.modal = Modal.More }) { Glyph("add", "更多功能") }
                    }
                }
            }
        },
        scrollBehavior = scrollBehavior,
        colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
    )
}

@Composable private fun StarpostBottomBar(current: String, ui: UiActions, unified: Boolean) {
    val pages = if (unified) shellRootPages else rootPages
    val labels = if (unified) shellLabels else rootLabels
    val glyphs = if (unified) shellGlyphs else rootGlyphs
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
    Surface(
        shape = shape,
        color = colors.surfaceContainerLowest,
        border = BorderStroke(1.dp, colors.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.navigationBarsPadding().fillMaxWidth().selectableGroup().padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            pages.forEachIndexed { index, page ->
                val selected = page == current
                val ink = if (selected) colors.onPrimaryContainer else colors.outline
                Column(
                    Modifier.weight(1f).heightIn(min = 49.dp).clip(RoundedCornerShape(16.dp))
                        .background(if (selected) colors.primaryContainer else Color.Transparent)
                        .selectable(selected, role = Role.Tab) { if (!selected) ui.go(page) },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
                ) {
                    Glyph(glyphs[index], modifier = Modifier.size(21.dp), color = ink)
                    Text(labels[index], color = ink, style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium, maxLines = 1)
                }
            }
        }
    }
}

@Composable private fun StarpostRail(current: String, ui: UiActions) {
    val colors = MaterialTheme.colorScheme
    NavigationRail(containerColor = colors.surfaceContainerLowest, modifier = Modifier.fillMaxHeight().navigationBarsPadding(),
        header = {
            Spacer(Modifier.height(20.dp))
            Glyph("mail", modifier = Modifier.size(32.dp), color = colors.primary)
            Spacer(Modifier.height(24.dp))
        }) {
        rootPages.forEachIndexed { index, page ->
            NavigationRailItem(
                selected = current == page,
                onClick = { if (current != page) ui.go(page) },
                icon = { Glyph(rootGlyphs[index]) },
                label = { Text(rootLabels[index]) },
                colors = NavigationRailItemDefaults.colors(
                    indicatorColor = colors.primaryContainer, selectedIconColor = colors.onPrimaryContainer,
                    selectedTextColor = colors.onPrimaryContainer, unselectedIconColor = colors.outline, unselectedTextColor = colors.outline,
                ),
            )
        }
    }
}

@Composable internal fun StarpostConnecting(vm: StarpostClient, state: ClientState) {
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center) {
        LoadingIndicator()
        Text("正在连接星邮", style = MaterialTheme.typography.titleLarge)
        if (state.error.isNotEmpty()) {
            Text(state.error)
            Button(onClick = vm::retryStart) { Text("重试") }
        }
    }
}

internal fun requestFfaHubAuthentication(context: Context) {
    if (!StarpostHostAuthentication.request(context)) {
        val intent = Intent(context, EcosystemAccountActivity::class.java)
            .putExtra(EcosystemAccountActivity.EXTRA_MODE, "login")
        if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    }
}

@Composable internal fun LoginScreen(vm: StarpostClient, state: ClientState) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(Modifier.widthIn(max = 460.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Spacer(Modifier.height(12.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Surface(shape = RoundedCornerShape(18.dp), color = colors.primaryContainer) {
                    Glyph("lock", modifier = Modifier.padding(14.dp).size(28.dp), color = colors.onPrimaryContainer)
                }
                Spacer(Modifier.weight(1f))
                IconButton(onClick = { vm.theme(if (state.theme == "dark") "light" else "dark") }) {
                    Glyph(if (state.theme == "dark") "sun" else "moon", "切换深浅色")
                }
            }
            Text("使用 FFA Hub 统一认证", style = MaterialTheme.typography.headlineLarge, fontWeight = FontWeight.Bold)
            Text("星邮已接入 FFA Hub 统一账号体系。请前往 FFA Hub 认证页完成登录或设备配对，授权后将自动载入你的会话。",
                style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            Surface(
                modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp),
                color = colors.surfaceContainerLowest, border = BorderStroke(1.dp, colors.surfaceContainer),
            ) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("统一身份 · 安全授权", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    Text("使用 FFA Hub 账号完成认证并授权后，即可同步使用星邮社交与 Bot 服务。",
                        style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                    if (state.error.isNotEmpty()) Text(state.error, color = colors.error, style = MaterialTheme.typography.bodyMedium)
                    Button(
                        onClick = { requestFfaHubAuthentication(context) },
                        shape = RoundedCornerShape(14.dp),
                        enabled = !state.working,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    ) {
                        if (state.working) {
                            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                            Spacer(Modifier.width(8.dp))
                            Text("正在连接…")
                        } else {
                            Text("前往 FFA Hub 认证")
                            Spacer(Modifier.width(8.dp))
                            Glyph("chevron", modifier = Modifier.size(18.dp))
                        }
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable internal fun StarpostSegments(
    choices: List<Pair<String, String>>,
    selected: String,
    modifier: Modifier = Modifier,
    choose: (String) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Row(
        modifier.clip(CircleShape).background(colors.surfaceContainerLow).selectableGroup().padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        choices.forEach { (value, label) ->
            val active = selected == value
            Text(
                label, Modifier.clip(CircleShape).background(if (active) colors.surfaceContainerLowest else Color.Transparent)
                    .selectable(active, role = Role.Tab) { choose(value) }.padding(horizontal = 10.dp, vertical = 8.dp),
                color = if (active) colors.onSurface else colors.onSurfaceVariant,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                maxLines = 1,
            )
        }
    }
}

@Composable internal fun ChoiceTabs(choices:List<Pair<String,String>>,selected:String,choose:(String)->Unit){
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),horizontalArrangement=Arrangement.spacedBy(8.dp)){choices.forEach{(key,label)->FilterChip(selected=key==selected,onClick={choose(key)},label={Text(label)},leadingIcon=if(key==selected){{Glyph("check",modifier=Modifier.size(18.dp))}}else null)}}
}
@Composable internal fun SectionTitle(title:String,description:String="") {Column(Modifier.padding(vertical=8.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){Text(title,style=MaterialTheme.typography.titleLarge,fontWeight=FontWeight.Bold);if(description.isNotEmpty())Text(description,style=MaterialTheme.typography.bodyMedium,color=MaterialTheme.colorScheme.onSurfaceVariant)}}
@Composable internal fun EmptyState(title:String="这里还很安静",hint:String="新的故事，会从一次问候开始。") {Column(Modifier.fillMaxWidth().padding(32.dp),horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(12.dp)){Surface(shape=RoundedCornerShape(32.dp),color=MaterialTheme.colorScheme.secondaryContainer){Glyph("spark",modifier=Modifier.padding(24.dp).size(36.dp),color=MaterialTheme.colorScheme.onSecondaryContainer)};Text(title,style=MaterialTheme.typography.titleLarge);Text(hint,style=MaterialTheme.typography.bodyMedium,color=MaterialTheme.colorScheme.onSurfaceVariant)}}
@Composable internal fun Avatar(label:String,kind:String="",modifier:Modifier=Modifier,avatarId:String="",avatarVersion:String="",onMention:(()->Unit)?=null,onPoke:(()->Unit)?=null) {
    val open=LocalAvatarProfile.current
    val clickable=kind!="group"&&avatarId.matches(Regex("\\d{5,12}H?"))&&open!=null
    val interaction=if(clickable)Modifier.combinedClickable(onClickLabel="查看个人主页",onLongClickLabel=if(onMention!=null)"@此人" else null,onLongClick=onMention,onDoubleClick=onPoke,onClick={open?.invoke(avatarId)})else Modifier
    Surface(modifier.size(52.dp).then(interaction),shape=RoundedCornerShape(if(kind=="group")18.dp else 26.dp),color=if(kind=="group")MaterialTheme.colorScheme.tertiaryContainer else MaterialTheme.colorScheme.primaryContainer){Box(contentAlignment=Alignment.Center){if(kind=="group")Glyph("people",color=MaterialTheme.colorScheme.onTertiaryContainer)else Text(label.take(1).ifEmpty{"✦"},style=MaterialTheme.typography.titleLarge,color=MaterialTheme.colorScheme.onPrimaryContainer,fontWeight=FontWeight.Bold);if(kind!="group")AvatarPicture(avatarId,avatarVersion,label)}}
}
@Composable internal fun Entry(title:String,subtitle:String="",kind:String="",trailing:String="",avatarId:String="",avatarVersion:String="",accountTitle:String="",accountTitleStyle:JSONObject?=null,click:()->Unit) {Surface(onClick=click,shape=RoundedCornerShape(24.dp),color=MaterialTheme.colorScheme.surfaceContainerLow,modifier=Modifier.fillMaxWidth()){Row(Modifier.padding(16.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(14.dp)){Avatar(title,kind,avatarId=avatarId,avatarVersion=avatarVersion);Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(5.dp)){Text(title,style=MaterialTheme.typography.titleMedium,maxLines=1,overflow=TextOverflow.Ellipsis);AccountTitleBadge(accountTitle,style=accountTitleStyle);if(subtitle.isNotEmpty())Text(subtitle,style=MaterialTheme.typography.bodyMedium,color=MaterialTheme.colorScheme.onSurfaceVariant,maxLines=2,overflow=TextOverflow.Ellipsis)};if(trailing.isNotEmpty())Text(trailing,style=MaterialTheme.typography.labelSmall,color=MaterialTheme.colorScheme.onSurfaceVariant)else Glyph("chevron",color=MaterialTheme.colorScheme.outline)}}}
@Composable internal fun ContentList(ui:UiActions,content:@Composable ColumnScope.()->Unit){
    val scroll=rememberScrollState()
    Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(horizontal=20.dp,vertical=8.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){content();Spacer(Modifier.height(24.dp))}
}
@Composable internal fun MessageImage(image:JSONObject?,ui:UiActions,onLongClick:(()->Unit)?=null,onClick:()->Unit={}) {
    if(image==null)return
    val encoded=image.str("base64");if(encoded.isEmpty()||encoded.length>1_400_000)return
    val bitmap by produceState<android.graphics.Bitmap?>(null,encoded){value=withContext(Dispatchers.Default){runCatching{val bytes=Base64.decode(encoded,Base64.DEFAULT);val bounds=BitmapFactory.Options().apply{inJustDecodeBounds=true};BitmapFactory.decodeByteArray(bytes,0,bytes.size,bounds);var sample=1;while(bounds.outWidth/sample>800||bounds.outHeight/sample>800)sample*=2;BitmapFactory.decodeByteArray(bytes,0,bytes.size,BitmapFactory.Options().apply{inSampleSize=sample})}.getOrNull()}}
    bitmap?.let {Image(it.asImageBitmap(),"图片，长按收藏表情包",Modifier.widthIn(max=260.dp).heightIn(max=280.dp).clip(RoundedCornerShape(16.dp)).combinedClickable(onClick=onClick,onLongClick=onLongClick?:{ui.vm.collect(image)}),contentScale=ContentScale.Fit)}
}
@Composable internal fun Bubble(ui:UiActions,m:JSONObject,self:Boolean,text:String=m.str("text")+m.str("emoji"),label:String=m.str("senderNickname",m.str("sender")),onMention:((String,String)->Unit)?=null,onPoke:((String)->Unit)?=null,onLongClick:(()->Unit)?=null,onClick:(()->Unit)?=null,onForward:(()->Unit)?=null,selected:Boolean=false){
    val account=ui.vm.state.value.account
    val avatarId=when(m.str("direction")){"human"->account.str("humanId");"bot"->account.str("botId");else->m.str("sender")}
    val mentionLabel=when(m.str("direction")){"human"->account.str("nickname");"bot"->account.rows("bots").find{it.str("botId")==avatarId}?.str("nickname")?:"我的 bot";else->m.str("senderNickname",m.str("sender"))}
    val avatarVersion=when(m.str("direction")){"human"->account.str("avatarVersion");"bot"->account.rows("bots").find{it.str("botId")==avatarId}?.str("avatarVersion")?:"";else->m.str("senderAvatarVersion")}
    Column(Modifier.fillMaxWidth(),horizontalAlignment=if(self)Alignment.End else Alignment.Start,verticalArrangement=Arrangement.spacedBy(5.dp)){
        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
        Avatar(label,modifier=Modifier.size(32.dp),avatarId=if(m.optBoolean("anonymous"))"" else avatarId,avatarVersion=avatarVersion,onMention=onMention?.let{{it(avatarId,mentionLabel)}},onPoke=onPoke?.let{{it(avatarId)}})
        Text("$label · ${time(m.str("at"))}",style=MaterialTheme.typography.labelSmall,color=MaterialTheme.colorScheme.onSurfaceVariant,modifier=if(m.str("sender").matches(Regex("\\d{5,12}H?")))Modifier.clickable{ui.go("profile",m.str("sender"))}else Modifier)
        }
        AccountTitleBadge(m.str("senderTitle"),style=m.optJSONObject("senderTitleStyle"))
        Surface(shape=RoundedCornerShape(topStart=20.dp,topEnd=20.dp,bottomStart=if(self)20.dp else 7.dp,bottomEnd=if(self)7.dp else 20.dp),color=if(self)MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainerLow,contentColor=if(self)MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurface,border=if(selected)androidx.compose.foundation.BorderStroke(2.dp,MaterialTheme.colorScheme.primary)else null,modifier=Modifier.widthIn(max=560.dp).then(if(onLongClick!=null)Modifier.combinedClickable(onClick={onClick?.invoke()},onLongClick=onLongClick)else Modifier)){
            Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
                m.optJSONObject("quote")?.let{q->AccountTitleBadge(q.str("senderTitle"),style=q.optJSONObject("senderTitleStyle"));Surface(shape=RoundedCornerShape(12.dp),color=MaterialTheme.colorScheme.surfaceContainer){Text("${q.str("senderNickname",q.str("sender"))}：${q.str("text").ifEmpty{if(q.optBoolean("hasImage"))"[图片]" else ""}}",Modifier.padding(10.dp),style=MaterialTheme.typography.bodySmall)}}
                if(text.isNotEmpty()){if(onLongClick==null)androidx.compose.foundation.text.selection.SelectionContainer{Text(text,style=MaterialTheme.typography.bodyLarge)}else Text(text,style=if(m.optBoolean("recalled"))MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyLarge)}
                MessageImage(m.optJSONObject("image"),ui,onLongClick=onLongClick,onClick={onClick?.invoke()})
                m.optJSONObject("forward")?.let{ForwardCard(it){onForward?.invoke()}}
            }
        }
    }
}
@Composable private fun ModalContent(ui:UiActions,state:ClientState){when(val modal=ui.modal){
    null->Unit
    is Modal.Report->ReportDialog(ui,state,modal)
    is Modal.Confirm->AlertDialog(onDismissRequest={ui.modal=null},title={Text(modal.title)},text={Text(modal.message)},confirmButton={TextButton(onClick={ui.modal=null;modal.submit()}){Text("确认")}},dismissButton={TextButton(onClick={ui.modal=null}){Text("取消")}})
    is Modal.Form->{val values=remember(modal){mutableStateMapOf<String,String>().apply{modal.fields.forEach{put(it.key,it.initial)}}};AlertDialog(onDismissRequest={ui.modal=null},title={Text(modal.title)},text={Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(12.dp)){if(modal.hint.isNotEmpty())Text(modal.hint);modal.fields.forEach{f->OutlinedTextField(values[f.key]?:"",{values[f.key]=it},Modifier.fillMaxWidth(),label={Text(f.label)},visualTransformation=if(f.secret)PasswordVisualTransformation()else VisualTransformation.None,singleLine=true)}}},confirmButton={TextButton(onClick={ui.modal=null;modal.submit(values.toMap())}){Text("确定")}},dismissButton={TextButton(onClick={ui.modal=null}){Text("取消")}})}
    Modal.More->ModalBottomSheet(onDismissRequest={ui.modal=null}){Column(Modifier.navigationBarsPadding().verticalScroll(rememberScrollState()).padding(24.dp),verticalArrangement=Arrangement.spacedBy(12.dp)){
        SectionTitle("开启新的故事","朋友、群聊和你的 bot，都在这里。")
        val entries=listOf(Triple("添加朋友","通过昵称或 ID 搜索","search"),Triple("发起群聊","邀请朋友们一起聊聊","groupCreate"),Triple("我的 bot","给当前绑定的 bot 发消息","owner"),Triple("发现广场","浏览公开动态和对局","square"),Triple("Bot 会话","只读查看它的私聊和群聊","chats"),Triple("动态","分享日常，查看好友与 bot 的动态","feed"),Triple("漂流瓶","投瓶、捞瓶，遇见新朋友","bottles"),Triple("时间胶囊","把此刻寄给未来的自己","capsules"))
        entries.forEach{(title,hint,page)->Entry(title,hint){if(page=="publicGames"){ui.go("botGames",kind="public")}else ui.go(page,kind=if(page=="botGames")"own" else "private")}}
    }}
    is Modal.Stickers->ModalBottomSheet(onDismissRequest={ui.modal=null}){
        var pictures by remember{mutableStateOf<List<JSONObject>>(emptyList())};var files by remember{mutableStateOf<List<java.io.File>>(emptyList())};var offset by remember{mutableIntStateOf(0)}
        LaunchedEffect(Unit){files=ui.vm.favorites()};LaunchedEffect(files,offset){pictures=files.drop(offset).take(12).map{ui.vm.sticker(it)}}
        Column(Modifier.padding(24.dp).navigationBarsPadding(),verticalArrangement=Arrangement.spacedBy(12.dp)){SectionTitle("我的表情包","长按聊天里的图片即可收藏。点击表情包立即发送，文字草稿保留。");if(files.isEmpty())EmptyState("还没有收藏","收到喜欢的表情包时，长按保存。")
            pictures.chunked(3).forEach { row->Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){row.forEach{picture->Surface(onClick={ui.modal=null;modal.select(picture)},shape=RoundedCornerShape(20.dp),color=MaterialTheme.colorScheme.surfaceContainer,modifier=Modifier.weight(1f).height(100.dp)){Box(Modifier.padding(8.dp),contentAlignment=Alignment.Center){MessageImage(picture,ui){ui.modal=null;modal.select(picture)}}}};repeat(3-row.size){Spacer(Modifier.weight(1f))}}}
            Row{TextButton(enabled=offset>0,onClick={offset-=12}){Text("上一页")};Spacer(Modifier.weight(1f));TextButton(enabled=offset+12<files.size,onClick={offset+=12}){Text("下一页")}}
        }
    }
}}
