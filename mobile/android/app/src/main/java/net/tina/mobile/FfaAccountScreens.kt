package net.tina.mobile

import android.content.Intent
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.tina.mobile.HubLoginUiState.Step
import org.json.JSONArray
import org.json.JSONObject

private val LocalPalette = staticCompositionLocalOf<CooV2Colors> { error("缺少账号主题") }
private val p: CooV2Colors @Composable get() = LocalPalette.current
private val cardShape = RoundedCornerShape(18.dp)
private val heroShape = RoundedCornerShape(23.dp)
private val mdShape = RoundedCornerShape(14.dp)
private val smShape = RoundedCornerShape(12.dp)
private val xsShape = RoundedCornerShape(9.dp)
private val capsule = RoundedCornerShape(999.dp)

private val pages = linkedMapOf("security" to "安全与账号", "login" to "登录", "pair" to "配对批准")

fun showFfaAccount(activity: EcosystemAccountActivity) {
    activity.setContent {
        var resumed by remember { mutableIntStateOf(0) }
        DisposableEffect(activity) {
            val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) resumed++ }
            activity.lifecycle.addObserver(observer)
            onDispose { activity.lifecycle.removeObserver(observer) }
        }
        val dark = remember(resumed) { CooAppearance.isDark(activity) }
        val palette = remember(resumed, dark) { CooAppearance.v2Colors(activity) }
        SideEffect {
            activity.window.setBackgroundDrawable(ColorDrawable(palette.bg.toArgb()))
            @Suppress("DEPRECATION")
            activity.window.apply {
                statusBarColor = palette.bg.toArgb()
                navigationBarColor = palette.bg.toArgb()
            }
            WindowCompat.getInsetsController(activity.window, activity.window.decorView).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
        }
        val scheme = (if (dark) darkColorScheme() else lightColorScheme()).copy(
            primary = palette.brand, onPrimary = palette.onBrand,
            background = palette.bg, onBackground = palette.text,
            surface = palette.surface, onSurface = palette.text,
            surfaceVariant = palette.soft, onSurfaceVariant = palette.textSoft,
            outline = palette.lineStrong, outlineVariant = palette.line,
            secondaryContainer = palette.brandSoft, onSecondaryContainer = palette.brandInk,
            error = palette.danger, onError = palette.onBrand,
            errorContainer = palette.dangerSoft,
            onErrorContainer = if (dark) Color(0xFFFFBCBC) else Color(0xFF8D2B2B),
            surfaceContainerHigh = palette.surface)
        MaterialTheme(colorScheme = scheme) {
            CompositionLocalProvider(LocalPalette provides palette) { AccountPages(activity, resumed) }
        }
    }
}

@Composable
private fun AccountPages(activity: EcosystemAccountActivity, resumed: Int) {
    val initial = activity.intent.getStringExtra(EcosystemAccountActivity.EXTRA_MODE)?.takeIf { it in pages } ?: "security"
    var page by rememberSaveable { mutableStateOf(initial) }
    var hubUrl by rememberSaveable { mutableStateOf(FfaHubClient.DEFAULT_HUB_URL) }
    var serviceUrl by rememberSaveable { mutableStateOf(FfaHubClient.DEFAULT_STARPOST_URL) }
    val client = remember { FfaHubClient() }
    val pair = remember { ViewModelProvider(activity)[FfaPairState::class.java] }
    fun navigate(next: String) {
        if (page == next) return
        if (page == "login") ViewModelProvider(activity)[FfaHubLoginModel::class.java].resetHubLogin()
        if (page == "pair") pair.clearPairing()
        if (page == "security") pair.clearAcquisition()
        page = next
    }
    fun back() { if (page == initial || page == "security") activity.finish() else navigate("security") }
    BackHandler { back() }
    Column(Modifier.fillMaxSize().background(p.bg).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TextButton(
                onClick = ::back,
                shape = mdShape,
                colors = ButtonDefaults.textButtonColors(contentColor = p.textSoft),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
            ) { Text("← 返回", fontSize = 13.sp, fontWeight = FontWeight.Medium) }
            Spacer(Modifier.weight(1f))
            Row(
                Modifier.clip(smShape).background(p.soft).padding(3.dp),
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                pages.forEach { (key, label) ->
                    val active = page == key
                    Box(
                        Modifier.clip(xsShape)
                            .background(if (active) p.surface else Color.Transparent)
                            .clickable(role = Role.Tab) { navigate(key) }
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            label,
                            color = if (active) p.text else p.muted,
                            fontSize = 11.5.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
        key(page) {
            Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(if (page == "login") 16.dp else 10.dp)) {
                when (page) {
                    "login" -> LoginPage(activity, hubUrl, serviceUrl, { h, s -> hubUrl = h; serviceUrl = s }, ::navigate)
                    "pair" -> PairPage(activity, client, pair, hubUrl, initial == "pair") { navigate("security") }
                    else -> SecurityPage(activity, client, pair, resumed, ::navigate)
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }
}

@Composable
private fun Panel(
    color: Color = p.surface,
    borderColor: Color = p.line,
    hero: Boolean = false,
    padding: Dp = 16.dp,
    gap: Dp = 10.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(modifier = Modifier.fillMaxWidth(), shape = if (hero) heroShape else cardShape,
        color = color, contentColor = p.text, border = BorderStroke(1.dp, borderColor)) {
        Column(Modifier.padding(padding), verticalArrangement = Arrangement.spacedBy(gap), content = content)
    }
}

@Composable
private fun Heading(value: String, size: Int = 20) =
    Text(value, color = p.text, fontSize = size.sp, lineHeight = (size + 6).sp, fontWeight = FontWeight.Bold)

@Composable
private fun Note(value: String, color: Color = p.muted) =
    Text(value, color = color, fontSize = 13.sp, lineHeight = 19.sp)

@Composable
private fun Mono(value: String, color: Color = p.muted, size: Int = 11) =
    Text(value, color = color, fontFamily = FontFamily.Monospace, fontSize = size.sp,
        maxLines = 2, overflow = TextOverflow.Ellipsis)

@Composable
private fun Action(
    label: String,
    enabled: Boolean = true,
    secondary: Boolean = false,
    outlined: Boolean = false,
    minHeight: Dp = if (secondary || outlined) 40.dp else 44.dp,
    click: () -> Unit,
) {
    if (outlined) {
        OutlinedButton(
            onClick = click,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth().heightIn(min = minHeight),
            shape = mdShape,
            border = BorderStroke(1.dp, if (enabled) p.lineStrong else p.line),
            colors = ButtonDefaults.outlinedButtonColors(
                containerColor = p.surface,
                contentColor = p.textSoft,
                disabledContainerColor = p.inset,
                disabledContentColor = p.muted,
            ),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
        ) { Text(label, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis) }
    } else {
        Button(
            onClick = click,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth().heightIn(min = minHeight),
            shape = mdShape,
            colors = ButtonDefaults.buttonColors(
                containerColor = if (secondary) p.brandSoft else p.brand,
                contentColor = if (secondary) p.brandInk else p.onBrand,
            ),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
        ) { Text(label, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis) }
    }
}

@Composable
private fun Field(
    label: String,
    value: String,
    type: KeyboardType = KeyboardType.Text,
    placeholder: String = "",
    change: (String) -> Unit,
) {
    var reveal by remember(type) { mutableStateOf(false) }
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val isPassword = type == KeyboardType.Password
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text(label, color = p.muted, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
        Surface(
            modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
            shape = smShape,
            color = p.inset,
            border = BorderStroke(1.dp, if (focused) p.brand else p.line),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty() && placeholder.isNotEmpty()) {
                        Text(placeholder, color = p.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    BasicTextField(
                        value = value,
                        onValueChange = change,
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        interactionSource = interaction,
                        keyboardOptions = KeyboardOptions(keyboardType = type),
                        textStyle = TextStyle(color = p.text, fontSize = 13.5.sp),
                        cursorBrush = SolidColor(p.brand),
                        visualTransformation = if (isPassword && !reveal) PasswordVisualTransformation() else VisualTransformation.None,
                    )
                }
                if (isPassword) {
                    Text(
                        if (reveal) "隐藏" else "显示",
                        Modifier.clip(xsShape).clickable(role = Role.Button) { reveal = !reveal }
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        color = p.muted,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }
    }
}

@Composable
private fun ChipButton(
    label: String,
    bg: Color,
    ink: Color,
    borderColor: Color? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = xsShape,
        color = bg,
        contentColor = ink.copy(alpha = if (enabled) 1f else 0.45f),
        border = borderColor?.let { BorderStroke(1.dp, it) },
        modifier = Modifier.heightIn(min = 32.dp),
    ) {
        Box(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), contentAlignment = Alignment.Center) {
            Text(label, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
    }
}

private fun openBrowser(activity: EcosystemAccountActivity, url: String) {
    activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(FfaHubClient.transportUrl(url))))
}

@Composable
private fun LoginPage(activity: EcosystemAccountActivity, hub: String, service: String,
                      addresses: (String, String) -> Unit, navigate: (String) -> Unit) {
    val model = remember { ViewModelProvider(activity)[FfaHubLoginModel::class.java] }
    val ui by model.hubLogin.collectAsState()
    var intent by rememberSaveable { mutableStateOf("login") }
    var useCode by rememberSaveable { mutableStateOf(false) }
    var email by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var nickname by rememberSaveable { mutableStateOf("") }
    var settings by remember { mutableStateOf(false) }
    var hubInput by remember { mutableStateOf(hub) }
    var serviceInput by remember { mutableStateOf(service) }
    var message by remember { mutableStateOf("") }
    var browserOpened by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(ui.completed) {
        if (ui.completed) {
            val requested = activity.intent.getStringArrayListExtra(EcosystemAccountActivity.EXTRA_SERVICES)
            if (requested == listOf("starpost")) activity.finish() else navigate("security")
        }
    }
    fun browse() {
        try { openBrowser(activity, ui.authorizationUrl) } catch (e: Exception) { message = "无法打开系统浏览器" }
    }
    LaunchedEffect(ui.authorizationUrl) {
        if (ui.authorizationUrl.isNotEmpty() && browserOpened != ui.authorizationUrl) {
            browserOpened = ui.authorizationUrl
            browse()
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        val logoInk = if (p.bg.luminance() > 0.5f) p.accent else p.onBrand
        Box(Modifier.size(44.dp).background(p.brand, mdShape), contentAlignment = Alignment.Center) {
            Text("F", color = logoInk, fontSize = 24.sp, fontWeight = FontWeight.ExtraBold)
            Spacer(Modifier.align(Alignment.BottomCenter).padding(bottom = 5.dp).size(19.dp, 4.dp)
                .background(logoInk.copy(alpha = .7f), capsule))
        }
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Heading("FFA hub", 18)
            Text("ONE IDENTITY · V2", color = p.muted, fontSize = 9.5.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 1.2.sp)
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("一个身份，自由连接每个世界", 21)
        Note("FFA hub 把邮箱、bot 与外部服务收在同一个主体下。每次登录星邮，都由你选择主体并确认授权。", p.textSoft)
    }
    Panel(p.inset, padding = 14.dp, gap = 10.dp) {
        for ((title, detail) in listOf(
            "授权码 + PKCE" to "授权码一次一用，公共客户端不留密钥",
            "撤权即时生效" to "可随时在安全与账号中撤回宿主授权",
            "短码配对" to "设备只持有受限安装凭据",
        )) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                Text("✓", color = p.brand, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                Text("$title：$detail", color = p.textSoft, fontSize = 12.5.sp, lineHeight = 18.sp)
            }
        }
    }
    Panel(padding = 16.dp, gap = 12.dp) {
        Heading(when (ui.step) {
            Step.HubChoice -> "选择 Hub 主体"
            Step.Consent -> "授权登录星邮"
            Step.BusinessChoice -> "选择星邮业务号"
            Step.BrowserPending -> "等待浏览器授权"
            else -> if (intent == "register") "创建 FFA 主账号" else "使用 FFA 主账号登录"
        }, 16)
        when (ui.step) {
            Step.Idle, Step.Credentials -> {
                Field("邮箱", email, KeyboardType.Email, placeholder = "name@example.com") { email = it }
                if (!useCode || intent == "register") Field("密码", password, KeyboardType.Password, placeholder = "输入主账号密码") { password = it }
                if (useCode || intent == "register") {
                    Field("邮箱验证码", code, KeyboardType.Number, placeholder = "输入收到的验证码") { code = it }
                    Action("发送验证码", !ui.busy && email.isNotBlank(), true) { model.sendHubCode(intent, hub, service, email) }
                }
                if (intent == "register") Field("昵称", nickname, placeholder = "用于显示的主体名称") { nickname = it }
                Action(if (intent == "register") "注册" else "登录", !ui.busy && email.isNotBlank()) {
                    val otp = useCode || intent == "register"
                    model.submitHubCredentials(intent, hub, service, email, if (otp) "code" else "password",
                        password.takeIf { !otp || intent == "register" }, code.takeIf { otp }, nickname.takeIf { intent == "register" })
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    if (intent == "login") {
                        Text(
                            if (useCode) "改用密码" else "改用验证码",
                            Modifier.clip(xsShape).clickable(enabled = !ui.busy, role = Role.Button) { useCode = !useCode }
                                .padding(horizontal = 4.dp, vertical = 6.dp),
                            color = p.brand, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                        )
                    } else Spacer(Modifier.width(1.dp))
                    Text(
                        if (intent == "register") "已有账号，登录" else "创建新账号",
                        Modifier.clip(xsShape).clickable(enabled = !ui.busy, role = Role.Button) {
                            intent = if (intent == "login") "register" else "login"
                            password = ""; code = ""
                            model.resetHubLogin()
                        }.padding(horizontal = 4.dp, vertical = 6.dp),
                        color = p.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium,
                    )
                }
            }
            Step.HubChoice, Step.BusinessChoice -> ui.accounts.forEach { option ->
                Action("${option.nickname}  ·  ${option.id}", !ui.busy, true) {
                    if (ui.step == Step.HubChoice) model.selectHubAccount(option.id) else model.selectBusinessAccount(option.id)
                }
            }
            Step.Consent -> {
                ui.account?.let {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(it.nickname, Modifier.weight(1f), color = p.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        Pill(it.id, p.brandSoft, p.brandInk, dot = null)
                    }
                }
                Note("允许星邮使用此 Hub 主体建立业务会话。")
                Action("同意并登录星邮", !ui.busy) { model.confirmHubAuthorize() }
            }
            Step.BrowserPending -> {
                Note("在系统浏览器完成授权，然后返回这里。")
                Action("已授权，完成登录", !ui.busy) { model.pollBrowserHub() }
                Action("重新打开浏览器", outlined = true, click = ::browse)
            }
        }
        if (ui.step !in listOf(Step.Idle, Step.Credentials)) {
            Text(
                "重新登录",
                Modifier.clip(xsShape).clickable(enabled = !ui.busy, role = Role.Button) { model.resetHubLogin() }
                    .padding(horizontal = 4.dp, vertical = 4.dp),
                color = p.brand, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
            )
        }
        if (ui.message.isNotEmpty()) {
            Surface(Modifier.fillMaxWidth(), shape = smShape, color = p.warnSoft) {
                Text(ui.message, Modifier.padding(horizontal = 12.dp, vertical = 8.dp), color = p.warn, fontSize = 12.sp)
            }
        }
        if (ui.busy) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
    }
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.weight(1f)) { Action("宿主配对码登录", outlined = true, minHeight = 42.dp) { navigate("pair") } }
        Box(Modifier.weight(1f)) { Action("浏览器授权登录", !ui.busy, outlined = true, minHeight = 42.dp) { model.startBrowserHub(service) } }
    }
    Text(
        "登录服务器",
        Modifier.clip(xsShape).clickable(role = Role.Button) { settings = !settings }.padding(horizontal = 4.dp, vertical = 4.dp),
        color = p.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium,
    )
    if (settings) Panel(padding = 14.dp, gap = 10.dp) {
        Field("Hub HTTPS 地址", hubInput, KeyboardType.Uri) { hubInput = it }
        Field("星邮 HTTPS 地址", serviceInput, KeyboardType.Uri) { serviceInput = it }
        Action("应用地址", !ui.busy) {
            try {
                val h = FfaHubClient.baseUrl(hubInput)
                val s = FfaHubClient.baseUrl(serviceInput)
                addresses(h, s); settings = false; message = ""
                password = ""; code = ""
                model.resetHubLogin()
            } catch (e: Exception) { message = "请输入有效的 HTTPS 服务根地址" }
        }
    }
    if (message.isNotEmpty()) {
        Surface(Modifier.fillMaxWidth(), shape = smShape, color = p.warnSoft) {
            Text(message, Modifier.padding(horizontal = 12.dp, vertical = 8.dp), color = p.warn, fontSize = 12.5.sp)
        }
    }
}

internal class FfaPairState : ViewModel() {
    var pairing by mutableStateOf<FfaHubClient.Pairing?>(null)
    var secret = ""
    var autoPairConsumed = false
    var generating by mutableStateOf(false)
    var pairError by mutableStateOf("")
    private var beginJob: Job? = null

    fun begin(client: FfaHubClient, base: String, label: String) {
        clearPairing()
        generating = true
        beginJob = viewModelScope.launch {
            try {
                secret = FfaHubClient.generateHostSecret()
                val challenge = FfaHubClient.sha256Hex(secret)
                pairing = withContext(Dispatchers.IO) { client.beginHostLogin(base, challenge, label) }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { pairError = e.message ?: "无法生成配对短码" }
            finally { if (isActive) generating = false }
        }
    }

    fun clearPairing() {
        beginJob?.cancel()
        generating = false
        pairing = null
        secret = ""
        pairError = ""
    }

    fun revokePrevious(client: FfaHubClient, previous: JSONObject) {
        viewModelScope.launch(Dispatchers.IO) {
            try { client.logoutHostLogin(previous.getString("hubBase"), previous.getString("bearerSecret")) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* The replacement credential is already saved. */ }
        }
    }

    var acquiring by mutableStateOf(false)
    var accounts by mutableStateOf(emptyList<String>())
    var needsLogin by mutableStateOf(false)
    var acquireMessage by mutableStateOf("")
    var sessionRevision by mutableIntStateOf(0)
    private var acquireJob: Job? = null

    fun clearAcquisition() {
        acquireJob?.cancel()
        acquiring = false
        accounts = emptyList()
        needsLogin = false
        acquireMessage = ""
    }

    fun acquire(client: FfaHubClient, store: EcosystemSessions, host: JSONObject, businessId: String? = null) {
        if (acquiring) return
        acquiring = true
        needsLogin = false
        acquireMessage = ""
        acquireJob = viewModelScope.launch {
            var ticket: EcosystemSessions.LoginAttempt? = null
            var completed = false
            try {
                ticket = store.beginLogin(listOf("starpost"))
                val result = withContext(Dispatchers.IO) {
                    client.acquireHostService(host.getString("hubBase"), host.getString("bearerSecret"), "starpost", businessId)
                }
                when (result) {
                    is FfaHubClient.Acquisition.Ready -> {
                        check(store.hostIdentity()?.getString("hostLoginId") == host.getString("hostLoginId")) { "宿主身份已改变" }
                        store.completeLogin(ticket, JSONArray().put(result.starpostSession(host)))
                        completed = true
                        accounts = emptyList()
                        acquireMessage = "星邮已通过宿主连接"
                        sessionRevision++
                    }
                    is FfaHubClient.Acquisition.BusinessAccountRequired -> {
                        accounts = result.accounts
                        needsLogin = accounts.isEmpty()
                        acquireMessage = if (needsLogin) "请先登录星邮并关联业务号" else "选择星邮业务号"
                    }
                    FfaHubClient.Acquisition.AuthorizationRequired, FfaHubClient.Acquisition.Pending -> {
                        accounts = emptyList()
                        needsLogin = true
                        acquireMessage = if (result == FfaHubClient.Acquisition.Pending) "宿主授权尚在等待批准" else "星邮需要服务授权"
                    }
                }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { acquireMessage = e.message ?: "宿主直连失败" }
            finally {
                if (!completed) ticket?.let(store::cancelLogin)
                if (isActive) acquiring = false
            }
        }
    }
}

@Composable
private fun PairPage(activity: EcosystemAccountActivity, client: FfaHubClient, state: FfaPairState,
                     base: String, autoPair: Boolean, connected: () -> Unit) {
    val sessions = remember { EcosystemSessions(activity) }
    val host = remember { sessions.hostIdentity() }
    val requested = activity.intent.getStringArrayListExtra(EcosystemAccountActivity.EXTRA_SERVICES).orEmpty()
    val label = remember { "CooDock · ${Build.MODEL}".take(80) }
    var attempt by remember { mutableIntStateOf(0) }
    var message by remember { mutableStateOf("") }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val pairing = state.pairing
    fun begin() { message = ""; state.begin(client, base, label) }
    LaunchedEffect(Unit) {
        if (autoPair && !state.autoPairConsumed) {
            state.autoPairConsumed = true
            if (host == null) begin()
        }
    }
    LaunchedEffect(pairing, attempt) {
        if (pairing == null) return@LaunchedEffect
        val secret = state.secret
        try {
            while (System.currentTimeMillis() < pairing.expiresAt) {
                when (val id = withContext(Dispatchers.IO) { client.hostIdentity(base, secret) }) {
                    FfaHubClient.Identity.Pending -> delay(3000)
                    is FfaHubClient.Identity.Ready -> {
                        check(id.hostLoginId == pairing.hostLoginId) { "批准的设备与此次配对不符" }
                        val identity = JSONObject().put("issuer", id.issuer).put("subject", id.subject)
                            .put("displayName", id.displayName).put("expiresAt", id.expiresAt)
                            .put("hostLoginId", id.hostLoginId).put("hubBase", base).put("bearerSecret", secret)
                        val previous = sessions.hostIdentity()
                        sessions.saveHostIdentity(identity)
                        if (previous != null) state.revokePrevious(client, previous)
                        if (requested.isEmpty() || "starpost" in requested) state.acquire(client, sessions, identity)
                        connected()
                        break
                    }
                }
            }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { message = e.message ?: "无法获取配对状态" }
    }
    LaunchedEffect(pairing) {
        if (pairing != null) do { now = System.currentTimeMillis(); delay(1000) } while (now < pairing.expiresAt)
    }
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Heading("批准新设备", 22)
        Note("配对码 5 分钟内有效 · 请核对设备名称和短码后再批准")
    }
    Panel(hero = true, padding = 16.dp, gap = 10.dp) {
        if (pairing == null) {
            if (host != null) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("已配对主体", color = p.muted, fontSize = 12.sp)
                    Spacer(Modifier.weight(1f))
                    Pill(host.getString("subject"), p.brandSoft, p.brandInk)
                }
            }
            if (state.generating) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note("正在生成配对短码…")
            } else {
                Action(if (host == null) "生成配对短码" else "重新配对新凭据", click = ::begin)
            }
            if (state.pairError.isNotEmpty()) {
                Surface(Modifier.fillMaxWidth(), shape = smShape, color = p.warnSoft) {
                    Text(state.pairError, Modifier.padding(horizontal = 12.dp, vertical = 8.dp), color = p.warn, fontSize = 12.sp)
                }
            }
        } else {
            val seconds = ((pairing.expiresAt - now).coerceAtLeast(0) + 999) / 1000
            Column(Modifier.fillMaxWidth().padding(vertical = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                Text(
                    pairing.shortCode,
                    Modifier.background(p.accent, smShape).padding(horizontal = 20.dp, vertical = 6.dp),
                    color = p.accentInk, fontSize = 20.sp, fontWeight = FontWeight.Bold,
                    letterSpacing = 3.sp, fontFamily = FontFamily.Monospace,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    if (seconds > 0) "剩余 %d:%02d".format(seconds / 60, seconds % 60) else "短码已过期",
                    color = if (seconds > 0) p.muted else p.warn,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
            HorizontalDivider(color = p.line)
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("设备", color = p.muted, fontSize = 12.sp, modifier = Modifier.width(58.dp))
            Text(label, color = p.textSoft, fontFamily = FontFamily.Monospace, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
        }
        if (requested.isNotEmpty()) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("请求服务", color = p.muted, fontSize = 12.sp, modifier = Modifier.width(58.dp))
                Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    requested.forEach { svc -> Pill(svc, p.brandSoft, p.brandInk) }
                }
            }
        }
    }
    Surface(Modifier.fillMaxWidth(), shape = smShape, color = p.brandSoft) {
        Text(
            "配对建立宿主身份。星邮与 Figure 的访问取决于已有服务授权。",
            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            color = p.brandInk, fontSize = 11.5.sp, lineHeight = 17.sp,
        )
    }
    if (message.isNotEmpty()) Panel(p.warnSoft, borderColor = p.warn.copy(alpha = 0.25f), padding = 12.dp) { Note(message, p.warn) }
    if (pairing != null && now < pairing.expiresAt) {
        Action("前往 FFA Hub 批准", minHeight = 48.dp) {
            try { openBrowser(activity, pairing.authorizationUrl) } catch (e: Exception) { message = "无法打开系统浏览器" }
        }
        if (message.isNotEmpty()) Action("重新查询批准状态", outlined = true, minHeight = 40.dp) { message = ""; attempt++ }
    } else if (pairing != null) {
        Action("重新生成配对码", click = ::begin)
    }
}

@Composable
private fun Pill(label: String, bg: Color, ink: Color, dot: Color? = ink) {
    Row(
        Modifier.heightIn(min = 22.dp).background(bg, capsule).padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (dot != null) Box(Modifier.size(5.dp).background(dot, CircleShape))
        Text(label, color = ink, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

@Composable
private fun SecurityPage(activity: EcosystemAccountActivity, client: FfaHubClient, pair: FfaPairState, resumed: Int, navigate: (String) -> Unit) {
    var revision by remember { mutableIntStateOf(0) }
    val store = remember(revision, resumed, pair.sessionRevision) { EcosystemSessions(activity) }
    val host = remember(store) { store.hostIdentity() }
    val hostExpired = remember(store) { host == null && store.hostIdentityState() == "expired" }
    val services = remember(store) { listOf("starpost" to "星邮", "flower-town" to "花语乡", "bottle" to "漂流瓶")
        .map { (id, label) -> Triple(id, label, store.inspectSession(id)) } }
    val now = System.currentTimeMillis()
    val independent = store.isIndependent
    val starpost = services.first().third.session?.takeIf { it.optString("issuer") == FfaHubClient.EXPECTED_ISSUER &&
        it.optLong("expiresAt") > now }
    val subject = (host ?: starpost)?.optString("subject").orEmpty()
    val name = (host ?: starpost)?.optString("displayName").orEmpty().ifBlank {
        if (subject.isNotEmpty()) "FFA 主体" else if (hostExpired) "宿主账号" else "尚未登录宿主账号"
    }
    val dangerInk = MaterialTheme.colorScheme.onErrorContainer
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf("") }
    var confirm by remember(store) { mutableStateOf("") }
    fun perform(success: String, work: () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            try { withContext(Dispatchers.IO) { work() }; notice = success }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { notice = e.message ?: "操作失败，请重试" }
            finally { busy = false; revision++ }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Heading("安全与账号", 22)
        Note("身份、会话与授权都在这里管")
    }
    Panel(hero = true, padding = 14.dp, gap = 10.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            val verified = subject.isNotEmpty()
            Box(
                Modifier.size(42.dp).background(if (verified) p.brand else p.brandSoft, smShape),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    if (subject.isEmpty()) "F" else name.take(1),
                    color = if (verified) p.onBrand else p.brandInk,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(name, color = p.text, fontSize = 16.sp, fontWeight = FontWeight.Bold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (subject.isNotEmpty()) Mono(subject)
            }
            if (hostExpired) Pill("宿主身份已过期", p.warnSoft, p.warn)
            else if (verified) Pill("已验证", p.okSoft, p.ok)
            else Pill("未配对", p.soft, p.muted)
        }
        if (host == null) Action("配对宿主账号", secondary = true) { navigate("pair") }
    }
    Panel(padding = 14.dp, gap = 8.dp) {
        Text("关联服务", color = p.text, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        services.forEach { (id, label, snapshot) ->
            val session = snapshot.session
            val expired = session?.let { it.has("expiresAt") && it.optLong("expiresAt") <= now } == true
            HorizontalDivider(color = p.line)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.size(30.dp).background(p.brandSoft, xsShape), contentAlignment = Alignment.Center) {
                    Text(label.take(1), color = p.brandInk, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(label, color = p.text, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                    session?.optString("serviceSubject", session.optString("subject"))?.takeIf { it.isNotBlank() }?.let { Mono(it) }
                }
                if (session == null) Pill("未连接", p.soft, p.muted)
                else if (expired) Pill("已过期", p.warnSoft, p.warn)
                else Pill("已连接", p.okSoft, p.ok)
            }
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                ChipButton("进入服务", p.surface, p.textSoft, borderColor = p.lineStrong, enabled = !busy) {
                    ServiceFrontends.open(activity, id)
                }
                if (session != null) {
                    ChipButton("移除本机缓存", p.dangerSoft, dangerInk, enabled = !busy) { confirm = id }
                }
                if (id == "starpost" && (session == null || expired)) {
                    if (host != null) {
                        ChipButton("宿主直连", p.brandSoft, p.brandInk, enabled = !busy && !pair.acquiring) {
                            pair.acquire(client, store, host)
                        }
                    }
                    ChipButton("统一登录", p.brandSoft, p.brandInk, enabled = !busy) { navigate("login") }
                }
            }
            if (id == "starpost") {
                if (pair.acquiring) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (pair.acquireMessage.isNotEmpty()) Note(pair.acquireMessage)
                if (host != null) pair.accounts.forEach { businessId ->
                    Action(businessId, !pair.acquiring, true) { pair.acquire(client, store, host, businessId) }
                }
                if (pair.needsLogin) Action("前往登录授权") { navigate("login") }
            }
        }
    }
    Panel(padding = 14.dp, gap = 8.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("独立服务空间", color = p.text, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    if (independent) "服务账号独立保存，切换 Coo 连接时继续使用。" else "服务账号跟随当前 Coo 连接。",
                    color = p.muted, fontSize = 11.5.sp, lineHeight = 16.sp,
                )
            }
            Switch(checked = independent, enabled = !busy, onCheckedChange = { confirm = "scope" })
        }
        Action("从 Coo 同步连接", !busy, secondary = true) {
            perform("连接已同步") { store.refresh(Settings(activity)) }
        }
    }
    if (notice.isNotEmpty()) {
        Surface(Modifier.fillMaxWidth(), shape = smShape, color = p.brandSoft) {
            Text(notice, Modifier.padding(horizontal = 12.dp, vertical = 9.dp), color = p.brandInk, fontSize = 12.5.sp)
        }
    }
    Panel(p.dangerSoft, borderColor = p.danger.copy(alpha = 0.25f), padding = 14.dp, gap = 8.dp) {
        Text("危险区", color = dangerInk, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        Text("撤销此设备的宿主登录，以及由它取得的服务授权。", color = dangerInk, fontSize = 11.5.sp, lineHeight = 17.sp)
        Button(
            onClick = { confirm = "logout" },
            enabled = host != null && !busy,
            modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
            shape = mdShape,
            colors = ButtonDefaults.buttonColors(containerColor = p.danger, contentColor = p.onBrand),
        ) { Text("退出宿主账号并撤权", fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold) }
    }
    if (confirm.isNotEmpty()) {
        val selected = services.find { it.first == confirm }
        val title = when (confirm) {
            "scope" -> if (independent) "切回当前连接的服务空间？" else "启用独立服务空间？"
            "logout" -> "撤销此设备的宿主登录？"
            else -> "移除本机的${selected?.second}会话？"
        }
        AlertDialog(onDismissRequest = { confirm = "" }, title = { Text(title) },
            text = { Text(when (confirm) {
                "scope" -> "首次启用会复制当前连接的服务账号。切换空间会保留两边已有的会话。"
                "logout" -> "FFA Hub 确认撤权后，本机会移除宿主凭据。"
                else -> "服务账号和服务器上的内容会保留。"
            }) },
            dismissButton = { TextButton(onClick = { confirm = "" }) { Text("取消") } },
            confirmButton = { TextButton(onClick = {
                pair.clearAcquisition()
                when (confirm) {
                    "scope" -> perform("服务空间已切换") { store.setIndependent(!independent) }
                    "logout" -> if (host != null) perform("宿主登录已撤销") {
                        check(client.logoutHostLogin(host.optString("hubBase", FfaHubClient.DEFAULT_HUB_URL), host.getString("bearerSecret"))) { "Hub 尚未确认撤权" }
                        store.clearHostIdentity()
                    }
                    else -> if (selected != null) perform("本机会话已移除") {
                        checkNotNull(store.compareAndClearSession(selected.first, selected.third.revision)) { "服务会话已改变，请重新确认" }
                    }
                }
                confirm = ""
            }) { Text("确认") } })
    }
}
