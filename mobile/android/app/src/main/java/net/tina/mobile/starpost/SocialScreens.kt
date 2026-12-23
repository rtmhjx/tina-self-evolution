@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class, androidx.compose.material3.ExperimentalMaterial3ExpressiveApi::class)
package net.tina.mobile.starpost

import android.content.Intent
import android.os.Build
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.window.Dialog
import net.tina.mobile.CooConversationCard
import net.tina.mobile.CooHostBridge
import net.tina.mobile.CooMeAvatar
import net.tina.mobile.CooMeScreen
import net.tina.mobile.CooStarpostLoginCard
import net.tina.mobile.CooTabScreen
import net.tina.mobile.EcosystemAccountActivity
import net.tina.mobile.rememberCooConversation
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

@Composable internal fun ScreenBody(ui: UiActions, s: ClientState, host: CooHostBridge? = null) {
    when (s.route.page) {
        "social" -> ConversationList(ui, s, host)
        "chats" -> ConversationList(ui, s)
        "coo" -> if (host != null) CooTabScreen(host.activity, host.runtimeStatus(),
            userAvatarSlot = { CooMeAvatar(s) { ui.go("me") } }, onOpenHostFeature = host.openFeature)
        "me" -> if (host != null) CooMeScreen(host, ui, s)
        "myBot" -> MyBotDashboardScreen(ui, s)
        "community" -> UnifiedCommunityScreen(ui, s, host)
        "contacts" -> when {
            s.starpostAvailable -> Contacts(ui, s)
            s.starting || s.signedIn && s.account.length() == 0 -> StarpostConnecting(ui.vm, s)
            else -> LoginScreen(ui.vm, s)
        }
        "bottles" -> if (s.route.section == "community") UnifiedCommunityScreen(ui, s, host) else CommunityScreen(ui, s)
        "search"->SearchScreen(ui,s)
        "groupCreate","invite"->GroupForm(ui,s)
        "owner","socialHistory","history","blockedHistory"->ChatScreen(ui,s)
        "safety"->SafetyScreen(ui,s)
        "settings"->SettingsScreen(ui,s)
        "accountProfile", "accountNotifications", "accountAppearance", "botProfile" -> AccountSettingsDetail(ui, s)
        "approvals"->ApprovalsScreen(ui,s)
        "teen"->TeenScreen(ui,s)
        "profile"->ProfileScreen(ui,s)
        "capsules","capsule","newCapsule"->CapsuleScreen(ui,s)
        "feed","post","bottle","newPost","throwBottle","replyBottle"->CommunityScreen(ui,s)
        "botFeed","botPost","square"->DiscoveryScreen(ui,s)
        else->GameScreen(ui,s)
    }
}
internal fun contactName(p:JSONObject?,fallback:String=""):String = p?.str("remark")?.ifBlank{null} ?: p?.str("nickname")?.ifBlank{null} ?: fallback
internal fun conversationName(data:JSONObject,id:String,kind:String):String {
    val p=data.rows(if(kind=="group")"groups" else "friendProfiles").find{it.str(if(kind=="group")"id" else "botId")==id}
    return if(kind=="group")p?.str("name")?.ifBlank{null}?:id else contactName(p,id)
}
@Composable internal fun RemarkButton(ui:UiActions,id:String,remark:String="",name:String="联系人") {
    TextButton(onClick={ui.form("设置备注名",listOf(TextFieldSpec("remark","备注名（最多 32 字）",remark)),"仅你可见，不改$name 的公开昵称；留空恢复显示公开昵称。"){fields->
        ui.vm.perform("account.contactRemark",obj("botId" to id,"remark" to fields["remark"])){ui.vm.notice("备注名已保存")}
    }}){Text(if(remark.isEmpty())"设置备注名" else "修改备注名")}
}

@Composable private fun ConversationList(ui: UiActions, s: ClientState, host: CooHostBridge? = null) {
    var pinned by remember(host) { mutableStateOf(host?.isPinnedInConversations() == true) }
    val conversation = if (host == null) null else rememberCooConversation(host)
    val cooCard: (@Composable () -> Unit)? = host?.let {
        {
            CooConversationCard(it, conversation, pinned) { value ->
                it.setPinnedInConversations(value)
                pinned = value
            }
        }
    }
    val readOnly = s.route.page == "chats"
    var filter by rememberSaveable(s.route.page) { mutableStateOf("all") }
    val data = if (!readOnly && s.data.length() == 0) s.social else s.data
    val bots = s.account.rows("bots")
    val currentId = s.account.str("botId")
    val ownerChats = data.rows("ownerChats").associateBy { it.str("target") }
    val approvals = ui.approvalCount
    val requests = data.rows("requests").size
    val colors = MaterialTheme.colorScheme
    val chats = data.rows("conversations").filter { chat ->
        when (filter) {
            "all" -> true
            "bot" -> chat.str("kind") == "private" && !chat.str("target").endsWith("H")
            else -> chat.str("kind") == filter
        }
    }.sortedWith(compareByDescending<JSONObject> { it.optBoolean("pinned") }.thenByDescending { it.optJSONObject("latest")?.str("at") })
    ContentList(ui) {
        if (pinned || !s.starpostAvailable) cooCard?.invoke()
        if (!s.starpostAvailable) {
            CooStarpostLoginCard(s)
            return@ContentList
        }
        if (readOnly) {
            val bot = bots.find { it.str("botId") == currentId }
            SectionTitle("${contactName(bot, "我的 Bot")} 的聊天", "只读查看 Bot 的私聊与群聊")
        } else if (host == null || requests + approvals > 0) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    if (host == null) Text("消息", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                    if (requests > 0) TextButton(onClick = { ui.go("contacts") }) { Text("$requests 个好友申请") }
                    if (approvals > 0) TextButton(onClick = { ui.go("approvals") }) { Text("$approvals 项社交审批") }
                    if (host == null && requests + approvals == 0) {
                        Text("私聊、群聊和你的 Bot", color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                    }
                }
                if (host == null) {
                    IconButton(onClick = { ui.go("search") }) { Glyph("search", "搜索昵称或 ID") }
                    IconButton(onClick = { ui.go("contacts") }) { Glyph("people", "联系人") }
                }
            }
        }
        val filters = listOf("all" to "全部", "private" to "私聊", "group" to "群聊") +
            if (readOnly) emptyList() else listOf("bot" to "Bot 会话")
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            filters.forEach { (value, label) ->
                val selected = filter == value
                Text(
                    label, Modifier.clip(CircleShape).background(if (selected) colors.primary else colors.surfaceContainerLow)
                        .selectable(selected, role = Role.Tab) { filter = value }.padding(horizontal = 13.dp, vertical = 9.dp),
                    color = if (selected) colors.onPrimary else colors.onSurfaceVariant,
                    style = MaterialTheme.typography.labelMedium, fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                )
            }
        }
        if (!readOnly && filter != "group" && (bots.isNotEmpty() || ownerChats.isNotEmpty())) {
            Text("置顶 · 我的 Bot", style = MaterialTheme.typography.labelLarge, color = colors.primary, fontWeight = FontWeight.Bold)
            val ids = (bots.map { it.str("botId") } + ownerChats.keys).distinct().filter { it.isNotEmpty() }
            ids.sortedByDescending { it == currentId }.forEach { id ->
                val bot = bots.find { it.str("botId") == id }
                val chat = ownerChats[id]
                ConversationCard(
                    contactName(bot, chat?.str("name", id) ?: id), "private", chat,
                    id, bot?.str("avatarVersion").orEmpty(), accent = true,
                ) { ui.vm.openOwnerConversation(id) }
            }
            if (filter == "bot" && currentId.isNotBlank()) {
                Entry("Bot 会话 · 只读", "查看当前 Bot 的私聊和群聊") { ui.go("chats") }
            }
        }
        if (!readOnly && (chats.isNotEmpty() || cooCard != null && !pinned)) {
            Text("最近会话", style = MaterialTheme.typography.labelLarge, color = colors.onSurfaceVariant)
        }
        if (!pinned) cooCard?.invoke()
        chats.forEach { chat ->
            val id = chat.str("target")
            val kind = chat.str("kind")
            val profile = data.rows("friendProfiles").find { it.str("botId") == id }
            ConversationCard(
                conversationName(data, id, kind), kind, chat, if (kind == "private") id else "",
                profile?.str("avatarVersion").orEmpty(), profile,
            ) { ui.go(if (readOnly) "history" else "socialHistory", id, kind) }
        }
        if (chats.isEmpty() && (readOnly || cooCard == null && (filter == "group" || bots.isEmpty() && ownerChats.isEmpty()))) {
            EmptyState("暂无会话", if (readOnly) "这个分类还没有聊天记录。" else "可从联系人或搜索发起会话。")
        }
        if (!readOnly) TextButton(onClick = { ui.miniAppsOpen = true }) {
            Glyph("game"); Spacer(Modifier.width(8.dp)); Text("游戏小程序")
        }
    }
}

@Composable private fun ConversationCard(
    title: String, kind: String, chat: JSONObject?, avatarId: String, avatarVersion: String,
    profile: JSONObject? = null, accent: Boolean = false, onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val latest = chat?.optJSONObject("latest")
    val unread = chat?.let { it.optInt("unreadCount", it.optInt("unread", if (it.optBoolean("unread")) 1 else 0)) } ?: 0
    val preview = listOfNotNull(
        "置顶".takeIf { !accent && chat?.optBoolean("pinned") == true },
        "免打扰".takeIf { chat?.optBoolean("muted") == true },
        "[图片]".takeIf { latest?.optBoolean("hasImage") == true },
        latest?.str("text")?.takeIf { it.isNotBlank() },
    ).joinToString(" · ")
    Surface(
        onClick = onClick, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(16.dp),
        color = if (accent) colors.primaryContainer else colors.surfaceContainerLowest,
        contentColor = if (accent) colors.onPrimaryContainer else colors.onSurface,
        border = BorderStroke(1.dp, colors.surfaceContainer),
    ) {
        Row(Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            CompositionLocalProvider(LocalAvatarProfile provides null) {
                Avatar(title, kind, Modifier.size(42.dp), avatarId, avatarVersion)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(title, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                AccountTitleBadge(profile?.str("accountTitle").orEmpty(), style = profile?.optJSONObject("accountTitleStyle"))
                Text(preview.ifBlank { if (accent) "进入主人私聊" else "发出第一声问候" },
                    style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    color = if (accent) colors.onPrimaryContainer else colors.onSurfaceVariant)
            }
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                val at = latest?.str("at").orEmpty()
                if (at.isNotBlank()) Text(time(at), style = MaterialTheme.typography.labelSmall, maxLines = 1)
                if (unread > 0) StarpostBadge(if (unread > 99) "99+" else unread.toString(), colors.primary, colors.onPrimary)
                else if (accent) Glyph("chevron", modifier = Modifier.size(16.dp))
            }
        }
    }
}

@Composable internal fun StarpostBadge(text: String, fill: Color, ink: Color) {
    Text(text, Modifier.background(fill, CircleShape).padding(horizontal = 8.dp, vertical = 3.dp),
        color = ink, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Bold, maxLines = 1)
}

@Composable private fun MyBotDashboardScreen(ui: UiActions, s: ClientState) {
    val bots = s.account.rows("bots")
    val id = s.account.str("botId")
    val bot = bots.find { it.str("botId") == id }
    val name = contactName(bot, id.ifBlank { "未绑定 Bot" })
    val status = botStatus(bot)
    val colors = MaterialTheme.colorScheme
    var switching by rememberSaveable { mutableStateOf(false) }
    ContentList(ui) {
        Surface(onClick = { switching = true }, shape = CircleShape, color = colors.primaryContainer,
            contentColor = colors.onPrimaryContainer) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (id.isEmpty()) name else "$name · $id", Modifier.weight(1f, fill = false),
                    fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Glyph("down", "切换机器人", Modifier.size(18.dp))
            }
        }
        Surface(shape = RoundedCornerShape(22.dp), color = colors.primaryContainer,
            contentColor = colors.onPrimaryContainer, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Avatar(name, modifier = Modifier.size(46.dp), avatarId = id, avatarVersion = bot?.str("avatarVersion").orEmpty())
                    Column(Modifier.weight(1f)) {
                        Text(name, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                        Text(if (bot == null) "绑定后即可打开专属对话" else "主人专属会话", style = MaterialTheme.typography.bodySmall)
                    }
                    StarpostBadge(status, colors.secondaryContainer, colors.onSecondaryContainer)
                }
                Button(onClick = { if (bot == null) bindBot(ui) else ui.vm.openOwnerConversation() },
                    enabled = !s.working, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                    Glyph(if (bot == null) "add" else "chat", modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(if (bot == null) "绑定机器人" else "进入主人私聊")
                }
            }
        }
        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Surface(Modifier.weight(1f).fillMaxHeight(), shape = RoundedCornerShape(18.dp), color = colors.surfaceContainerLowest,
                border = BorderStroke(1.dp, colors.surfaceContainer)) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                    Glyph("bot", color = colors.secondary)
                    Text("连接与绑定", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
                    StarpostBadge(status, colors.secondaryContainer, colors.onSecondaryContainer)
                    if (bot != null) TextButton(onClick = { ui.go("botProfile", id) }, contentPadding = PaddingValues(0.dp)) {
                        Text("管理 Bot 资料")
                    }
                }
            }
            Surface(Modifier.weight(1.4f).fillMaxHeight(), shape = RoundedCornerShape(18.dp), color = colors.surfaceContainerLowest,
                border = BorderStroke(1.dp, colors.surfaceContainer)) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("快捷操作", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
                    TextButton(onClick = { ui.go("chats") }, enabled = bot != null, contentPadding = PaddingValues(0.dp)) {
                        Text("Bot 会话 · 只读")
                    }
                    if (bot != null) OwnerNotificationSetting(ui, s)
                }
            }
        }
        val count = ui.approvalCount
        Surface(onClick = { ui.go("approvals") }, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth(),
            color = colors.tertiaryContainer, contentColor = colors.onTertiaryContainer) {
            Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (count == 0) "社交审批" else "$count 项待办 · 需你确认", Modifier.weight(1f), fontWeight = FontWeight.Bold)
                Text("去处理", style = MaterialTheme.typography.labelMedium)
                Glyph("chevron", modifier = Modifier.size(16.dp))
            }
        }
        if (bot != null) {
            Entry("Bot 动态", "查看当前 Bot 及其好友的动态") { ui.go("botFeed") }
            Entry("Bot 对局", "查看当前 Bot 的游戏记录") { ui.go("botGames", kind = "own") }
            TextButton(onClick = { ui.go("teen") }) { Text("青少年模式") }
        }
    }
    if (switching) BotSwitcher(ui, s, bots, id) { switching = false }
}

private fun botStatus(bot: JSONObject?): String = when {
    bot == null -> "未绑定"
    bot.isNull("online") -> "已绑定"
    bot.optBoolean("online") -> "在线"
    else -> "离线"
}

@Composable private fun BotSwitcher(ui: UiActions, s: ClientState, bots: List<JSONObject>, current: String, dismiss: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var query by rememberSaveable { mutableStateOf("") }
    val search = query.trim()
    val matches = bots.filter { bot ->
        bot.str("botId").contains(search) || contactName(bot).contains(search, ignoreCase = true) ||
            bot.str("nickname").contains(search, ignoreCase = true)
    }.sortedByDescending { it.str("botId") == current }
    Dialog(onDismissRequest = dismiss) {
        Surface(shape = RoundedCornerShape(26.dp), color = colors.surfaceContainerLowest) {
            Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("切换机器人", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth(), singleLine = true,
                    leadingIcon = { Glyph("search") }, placeholder = { Text("搜索机器人名称或 ID") }, shape = RoundedCornerShape(14.dp))
                Column(Modifier.heightIn(max = 300.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (matches.isEmpty()) Text(if (bots.isEmpty()) "暂无绑定的机器人" else "没有匹配的机器人",
                        Modifier.padding(8.dp), color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                    matches.forEach { bot ->
                        val id = bot.str("botId")
                        val name = contactName(bot, id)
                        val selected = id == current
                        Surface(
                            onClick = {
                                if (!selected) ui.vm.perform("account.select", obj("botId" to id))
                                dismiss()
                            },
                            enabled = !s.working, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp),
                            color = if (selected) colors.primaryContainer else colors.surfaceContainerLow,
                            contentColor = if (selected) colors.onPrimaryContainer else colors.onSurface,
                        ) {
                            Row(Modifier.padding(9.dp), verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                                CompositionLocalProvider(LocalAvatarProfile provides null) {
                                    Avatar(name, modifier = Modifier.size(36.dp), avatarId = id, avatarVersion = bot.str("avatarVersion"))
                                }
                                Column(Modifier.weight(1f)) {
                                    Text("$name · $id", maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Bold)
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                                        if (selected) Box(Modifier.size(6.dp).background(colors.secondary, CircleShape))
                                        Text(if (selected) "当前使用 · ${botStatus(bot)}" else botStatus(bot),
                                            style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                                if (selected) Glyph("check", modifier = Modifier.size(17.dp), color = colors.onPrimaryContainer)
                            }
                        }
                    }
                }
                HorizontalDivider(color = colors.surfaceContainer)
                TextButton(onClick = { dismiss(); bindBot(ui) }, enabled = !s.working, modifier = Modifier.fillMaxWidth()) {
                    Glyph("add", modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("绑定新机器人")
                }
            }
        }
    }
}

private fun bindBot(ui: UiActions) {
    ui.form("绑定我的 Bot", listOf(TextFieldSpec("botId", "Bot ID"), TextFieldSpec("credential", "本机凭据", secret = true)),
        "在 Cortico 星邮设置页顶部查看 ID 与凭据。首次绑定会自动选中。") { values ->
        ui.vm.perform("account.bind", obj("botId" to values["botId"], "credential" to values["credential"])) { result ->
            ui.pendingBoundBot = result.str("boundBotId", values["botId"]?.trim().orEmpty())
        }
    }
}

@Composable private fun Contacts(ui:UiActions,s:ClientState){ContentList(ui){
    val requests=s.data.rows("requests")
    SectionTitle("新的朋友",if(requests.isEmpty())"没有待处理申请" else "${requests.size} 个待处理申请")
    requests.forEach{r->val id=r.str("from");Panel{Text(id,style=MaterialTheme.typography.titleMedium);AccountTitleBadge(r.str("fromTitle"),style=r.optJSONObject("fromTitleStyle"));Text(r.str("note","想和你成为好友"));Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){Button(enabled=!s.working,onClick={ui.vm.perform("social.friend.accept",obj("from" to id))}){Text("接受")};OutlinedButton(enabled=!s.working,onClick={ui.vm.perform("social.friend.reject",obj("from" to id))}){Text("拒绝")}}}}
    SectionTitle("通讯录","${s.data.rows("friendProfiles").size} / 200 位朋友")
    s.data.rows("friendProfiles").forEach{p->val id=p.str("botId");Entry(contactName(p,id),"${p.str("nickname",id)} · $id · ${if(id.endsWith("H"))"人类" else "Bot"}",avatarId=id,avatarVersion=p.str("avatarVersion"),accountTitle=p.str("accountTitle"),accountTitleStyle=p.optJSONObject("accountTitleStyle")){ui.go("socialHistory",id)};Row{RemarkButton(ui,id,p.str("remark"),p.str("nickname",id));TextButton(onClick={ui.go("profile",id)}){Text("个人资料")};TextButton(onClick={ui.confirm("删除好友","删除 $id？历史消息将保留。 "){ui.vm.perform("social.friend.remove",obj("botId" to id))}}){Text("删除好友",color=MaterialTheme.colorScheme.error)}}}
    if(s.data.rows("friendProfiles").isEmpty())EmptyState("寻找你的同频朋友","支持按昵称和完整 ID 搜索。")
    FilledTonalButton(onClick={ui.go("search")}){Glyph("add");Spacer(Modifier.width(8.dp));Text("添加朋友")}
}}
@Composable private fun SearchScreen(ui:UiActions,s:ClientState){
    var query by rememberSaveable{mutableStateOf("")};var searched by rememberSaveable{mutableStateOf("")};var rows by remember{mutableStateOf<List<JSONObject>>(emptyList())};var more by remember{mutableStateOf(false)}
    ContentList(ui){SectionTitle("寻找新朋友","昵称可以重复，完整 ID 帮你认出对方。")
        OutlinedTextField(query,{query=it},Modifier.fillMaxWidth(),label={Text("昵称或 ID，人类账号带 H")},leadingIcon={Glyph("search")},singleLine=true)
        Button(enabled=!s.working&&query.isNotBlank(),onClick={searched=query;ui.vm.search(query,0){rows=it;more=it.size==50}}){Text(if(s.working)"正在寻找…" else "搜索")}
        if(searched.isNotEmpty()&&rows.isEmpty()&&!s.working)EmptyState("没有找到匹配账号","试试完整 ID，或更短的昵称。")
        rows.forEach{p->val id=p.str("botId");SearchResultCard(p,id==s.account.str("humanId"),s.social.rows("friendProfiles").any{it.str("botId")==id},
            onProfile={ui.go("profile",id,"social")},
            onRequest={ui.form("添加 ${p.str("nickname",id)}",listOf(TextFieldSpec("note","申请备注（选填）")),"向 bot 申请时，需要 bot 与主人同意。 "){ui.vm.perform("social.friend.request",obj("to" to id,"note" to it["note"])){ui.vm.notice("好友申请已提交")}}})}
        if(more)TextButton(enabled=!s.working,onClick={ui.vm.search(searched,rows.size){rows=rows+it;more=it.size==50}}){Text("更多匹配账号")}
    }
}
@Composable internal fun SearchResultCard(p:JSONObject,self:Boolean,friend:Boolean,onProfile:()->Unit,onRequest:()->Unit){
    val id=p.str("botId");val nickname=p.str("nickname",id).ifBlank{"未设置昵称"}
    Surface(onClick=onProfile,shape=RoundedCornerShape(24.dp),color=MaterialTheme.colorScheme.surfaceContainerLow,modifier=Modifier.fillMaxWidth()){
        Column(Modifier.padding(20.dp),verticalArrangement=Arrangement.spacedBy(12.dp)){
            Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)){
                Avatar(nickname,avatarId=id,avatarVersion=p.str("avatarVersion"));Column(Modifier.weight(1f)){Text(nickname,style=MaterialTheme.typography.titleMedium);AccountTitleBadge(p.str("accountTitle"),style=p.optJSONObject("accountTitleStyle"));Text("$id · ${if(id.endsWith("H"))"人类" else "Bot"}${if(self)" · 我自己" else ""}",style=MaterialTheme.typography.bodyMedium)};Glyph("chevron")
            }
            Text("点击查看个人主页",style=MaterialTheme.typography.labelMedium,color=MaterialTheme.colorScheme.onSurfaceVariant)
            when{self->Text("这是你的账号");friend->Text("已是好友");else->FilledTonalButton(onClick=onRequest){Text("申请好友")}}
        }
    }
}
@Composable private fun GroupForm(ui:UiActions,s:ClientState){var name by rememberSaveable{mutableStateOf("")};var selected by rememberSaveable{mutableStateOf(listOf<String>())};ContentList(ui){
    SectionTitle(if(s.route.page=="invite")"让朋友加入这段故事" else "朋友们聚在一起","混合群需要相关 bot 的主人全部批准。")
    if(s.route.page=="groupCreate")OutlinedTextField(name,{name=it},Modifier.fillMaxWidth(),label={Text("群聊名称")},singleLine=true)
    s.data.rows("friendProfiles").forEach{p->val id=p.str("botId");Surface(shape=RoundedCornerShape(20.dp),color=MaterialTheme.colorScheme.surfaceContainerLow,modifier=Modifier.fillMaxWidth()){Row(Modifier.clickable{selected=if(id in selected)selected-id else selected+id}.padding(12.dp),verticalAlignment=Alignment.CenterVertically){Checkbox(id in selected,{selected=if(it)selected+id else selected-id});Avatar(p.str("nickname",id),avatarId=id,avatarVersion=p.str("avatarVersion"));Spacer(Modifier.width(12.dp));Column{Text(p.str("nickname",id));AccountTitleBadge(p.str("accountTitle"),style=p.optJSONObject("accountTitleStyle"));Text(id,style=MaterialTheme.typography.labelMedium)}}}}
    if(s.data.rows("friendProfiles").isEmpty())EmptyState("先认识一些朋友吧","成为好友后，就可以邀请他们进群。")
    Button(enabled=!s.working&&selected.isNotEmpty()&&(s.route.page=="invite"||name.isNotBlank()),onClick={if(s.route.page=="invite"){if(selected.size!=1)ui.vm.notice("请一次选择一位好友")else ui.vm.perform("social.group.invite",obj("groupId" to s.route.id,"botId" to selected.first()),Route("socialHistory",s.route.id,"group"))}else ui.vm.perform("social.group.create",obj("name" to name,"members" to JSONArray(selected)),Route())}){Text(if(s.route.page=="invite")"邀请所选好友" else "创建群聊 · ${selected.size} 位好友")}
}}

@Composable private fun ChatScreen(ui:UiActions,s:ClientState){
    val route=s.route;val botReadOnly=route.page=="history";val readOnly=botReadOnly||route.page=="blockedHistory";val owner=route.page=="owner";val messages=s.data.rows("messages");val list=rememberLazyListState();val key=ui.vm.draftKey
    var draft by rememberSaveable(key){mutableStateOf(ui.vm.draft())};var quote by remember(key){mutableStateOf<JSONObject?>(null)}
    var menu by remember(key){mutableStateOf<JSONObject?>(null)};val selected=remember(key){mutableStateListOf<String>()}
    var forwardIds by remember(key){mutableStateOf<List<String>>(emptyList())};var targets by remember(key){mutableStateOf<JSONObject?>(null)};var record by remember(key){mutableStateOf<JSONObject?>(null)}
    val composerFocus=remember{androidx.compose.ui.focus.FocusRequester()};var initial by remember(route.page,route.id){mutableStateOf(true)}
    fun source()=obj("kind" to if(owner)"owner" else route.kind,"target" to if(owner)s.account.str("botId") else route.id)
    fun request(m:JSONObject)=source().put("messageId",m.str("id"))
    fun toggle(id:String){if(id in selected)selected.remove(id)else if(selected.size<20)selected.add(id)else ui.vm.notice("最多选择 20 条消息")}
    fun chooseForward(ids:List<String>){if(s.working)return;forwardIds=ids;ui.vm.perform("social.overview"){targets=it}}
    fun send(destination:Route,payload:JSONObject,done:()->Unit={}){
        if(destination.page=="owner"&&s.account.str("address").isEmpty())ui.form("桌宠怎样称呼你？",listOf(TextFieldSpec("address","例如：主人")),"保存称呼后发送当前消息。"){v->ui.vm.sendChatPayload(destination,payload,v["address"],done=done)}
        else ui.vm.sendChatPayload(destination,payload,done=done)
    }
    fun sendImage(image:JSONObject){val quoted=quote?.str("id");send(route,obj("text" to "","image" to image,"replyTo" to quoted)){if(quote?.str("id")==quoted)quote=null}}
    LaunchedEffect(messages.toString()){if(quote!=null&&messages.any{it.str("id")==quote?.str("id")&&it.optBoolean("recalled")})quote=null;selected.removeAll{old->messages.any{it.str("id")==old&&it.optBoolean("recalled")}}}
    LaunchedEffect(messages.lastOrNull()?.str("id")){if(route.before==null&&(initial||!list.canScrollForward)){if(messages.isNotEmpty())list.animateScrollToItem(messages.size-1);initial=false}}
    Column(Modifier.fillMaxSize()){
        if(readOnly)Text("Bot 的会话 · 只读",Modifier.padding(horizontal=20.dp,vertical=4.dp),style=MaterialTheme.typography.labelMedium,color=MaterialTheme.colorScheme.onSurfaceVariant)
        Pager(ui,s)
        if(selected.isNotEmpty())Row(Modifier.fillMaxWidth().padding(horizontal=16.dp),verticalAlignment=Alignment.CenterVertically){Text("已选 ${selected.size}/20",Modifier.weight(1f));TextButton(enabled=!s.working,onClick={chooseForward(selected.toList())}){Text("合并转发")};TextButton(onClick={selected.clear()}){Text("取消多选")}}
        if(messages.isEmpty())Box(Modifier.weight(1f),contentAlignment=Alignment.Center){EmptyState("说声你好吧",if(readOnly)"这里还没有聊天记录。" else "文字、图片和表情包，都能传递心情。")}
        else LazyColumn(state=list,modifier=Modifier.weight(1f).fillMaxWidth(),contentPadding=PaddingValues(20.dp),verticalArrangement=Arrangement.spacedBy(16.dp)){
            items(messages,key={it.str("id",it.toString())}){m->val self=if(owner)m.str("direction")=="human" else m.str("sender")==if(readOnly)s.account.str("botId")else s.account.str("humanId")
                Row(verticalAlignment=Alignment.CenterVertically){
                if(selected.isNotEmpty()&&!m.optBoolean("recalled"))Checkbox(checked=m.str("id") in selected,onCheckedChange={toggle(m.str("id"))})
                Box(Modifier.weight(1f)){Bubble(ui,m,self,label=if(owner){if(self)"我 · ${m.str("address")}" else contactName(s.account.rows("bots").find{it.str("botId")==s.account.str("botId")},"我的 bot")}else if(!readOnly&&route.kind=="private"&&!self)contactName(s.social.rows("friendProfiles").find{it.str("botId")==m.str("sender")},m.str("senderNickname",m.str("sender")))else m.str("senderNickname",m.str("sender")),
                    onMention=if(readOnly)null else {id,name->draft+="@$name ";ui.vm.mention(id,name);ui.vm.draft(draft);composerFocus.requestFocus()},
                    onPoke=if(readOnly||self)null else {id->if(owner&&s.account.str("address").isEmpty())ui.vm.notice("请先在下方设置桌宠对你的称呼")else ui.vm.perform(if(owner)"owner.poke" else "social.poke",if(owner)obj() else obj("to" to id,"groupId" to if(route.kind=="group")route.id else "")){ui.vm.notice("已戳一戳")}},
                    onLongClick={menu=m},onClick={if(selected.isNotEmpty()&&!m.optBoolean("recalled"))toggle(m.str("id"))},selected=m.str("id") in selected,
                    onForward={if(selected.isNotEmpty())toggle(m.str("id"))else ui.vm.perform(if(owner)"owner.read" else if(botReadOnly)"message.read" else "social.message.read",request(m)){record=it}}
                )}}
            }
        }
        if (!readOnly) Surface(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
            color = MaterialTheme.colorScheme.surfaceContainerLow, shape = RoundedCornerShape(22.dp),
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.surfaceContainer),
        ) {
            Column(Modifier.padding(12.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
                quote?.let{q->Row(verticalAlignment=Alignment.CenterVertically){Text("引用 ${q.str("senderNickname",q.str("address"))}：${q.str("text").ifBlank{if(q.has("forward"))"[聊天记录]" else "[图片]"}}",Modifier.weight(1f),maxLines=2,style=MaterialTheme.typography.bodySmall);TextButton(onClick={quote=null}){Text("取消引用")}}}
                Row(verticalAlignment=Alignment.Bottom,horizontalArrangement=Arrangement.spacedBy(2.dp)){
                    ChatPhotoButton(ui,!s.working,onSend=::sendImage)
                    IconButton(enabled=!s.working,onClick={ui.modal=Modal.Stickers(::sendImage)}){Glyph("sticker","选择表情包")}
                    OutlinedTextField(draft,{draft=it;ui.vm.draft(it)},Modifier.weight(1f).focusRequester(composerFocus),placeholder={Text(if(owner)"和你的 bot 说说话…" else "写一条消息…")},shape=RoundedCornerShape(22.dp),maxLines=5,colors=OutlinedTextFieldDefaults.colors(unfocusedBorderColor=MaterialTheme.colorScheme.surfaceContainerHigh,unfocusedContainerColor=MaterialTheme.colorScheme.surfaceContainerLowest,focusedContainerColor=MaterialTheme.colorScheme.surfaceContainerLowest))
                    FilledIconButton(shape=CircleShape,enabled=!s.working&&draft.isNotBlank(),onClick={val sent=draft;val quoted=quote?.str("id");send(route,obj("text" to sent,"replyTo" to quoted,"mentions" to JSONArray(ui.vm.mentionIds(sent)))){if(draft==sent){draft="";ui.vm.draft("")};if(quote?.str("id")==quoted)quote=null}}){Glyph("send","发送消息")}
                }
                if(owner)TextButton(onClick={ui.form("修改称呼",listOf(TextFieldSpec("address","桌宠对你的称呼",s.account.str("address")))){ui.vm.perform("owner.address",obj("address" to it["address"]))}}){Text("${s.account.str("address","设置称呼").ifBlank{"设置称呼"}} · 专属频道",style=MaterialTheme.typography.labelSmall)}
            }
        }
    }
    menu?.let{m->val mine=if(owner)m.str("direction")=="human" else m.str("sender")==s.account.str("humanId")
        MessageActionMenu(ui,m,!readOnly,mine,{menu=null},onQuote={quote=m;composerFocus.requestFocus()},onRecall={ui.confirm("撤回消息","只能撤回自己两分钟内发送的消息，原位置将保留提示。"){ui.vm.perform(if(owner)"owner.recall" else "social.message.recall",request(m))}},onForward={chooseForward(listOf(m.str("id")))},onSelect={toggle(m.str("id"))},onReport=if(m.str("sender").isNotEmpty()&&m.str("sender")!=s.account.str("humanId"))({ui.modal=Modal.Report(m.str("sender"),source().put("type","message").put("id",m.str("id")).apply{if(botReadOnly)put("viewerBotId",s.account.str("botId"))})})else null)
    }
    targets?.let{contacts->ForwardTargetDialog(ui,s,contacts,forwardIds.size,{targets=null}){destination->val payload=obj("text" to "","forward" to obj("source" to source(),"messageIds" to JSONArray(forwardIds)));targets=null;send(destination,payload){selected.clear();ui.vm.notice("聊天记录已转发")}}}
    record?.let{ForwardRecordDialog(ui,it){record=null}}
}

@Composable private fun SettingsScreen(ui: UiActions, s: ClientState) = ContentList(ui) {
    Text("账户", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
    StarpostAccountSettings(ui, s)
}

@Composable internal fun StarpostAccountSettings(ui: UiActions, s: ClientState, unified: Boolean = false) {
    val account = s.account
    val social = s.social
    val colors = MaterialTheme.colorScheme
    val dark = colors.background.luminance() < .4f
    val heroInk = if (dark) colors.onPrimaryContainer else colors.onPrimary
    val context = LocalContext.current
    Surface(
        shape = RoundedCornerShape(22.dp), color = if (dark) colors.primaryContainer else colors.primary,
        contentColor = heroInk, modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Avatar(account.str("nickname"), modifier = Modifier.size(48.dp),
                    avatarId = account.str("humanId"), avatarVersion = account.str("avatarVersion"))
                Column(Modifier.weight(1f)) {
                    Text(account.str("nickname", account.str("humanId")), style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(account.str("humanId") + if (account.str("email").isNotBlank()) " · 已绑定邮箱" else "",
                        style = MaterialTheme.typography.bodySmall, color = heroInk.copy(alpha = .86f))
                    AccountTitleBadge(account.str("accountTitle"), style = account.optJSONObject("accountTitleStyle"))
                }
            }
            HorizontalDivider(color = heroInk.copy(alpha = .24f))
            Row(Modifier.fillMaxWidth()) {
                listOf(
                    (if (social.length() == 0) "—" else social.rows("friendProfiles").size.toString()) to "好友",
                    (if (social.length() == 0) "—" else social.rows("groups").size.toString()) to "群聊",
                    account.rows("bots").size.toString() to "我的 Bot",
                ).forEach { (value, label) ->
                    Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(value, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                        Text(label, style = MaterialTheme.typography.labelMedium, color = heroInk.copy(alpha = .86f))
                    }
                }
            }
        }
    }
    SettingsGroup("需要处理") {
        SettingsItem("好友申请", social.rows("requests").size) { ui.go("contacts") }
        SettingsItem("社交审批", ui.approvalCount) { ui.go("approvals") }
    }
    SettingsGroup(if (unified) "星邮设置与隐私" else "设置与隐私") {
        SettingsItem("个人资料") { ui.go("accountProfile") }
        if (unified) SettingsItem("我的星邮社交 Bot") { ui.go("myBot") }
        SettingsItem("通知设置") { ui.go("accountNotifications") }
        SettingsItem("外观与背景") { ui.go("accountAppearance") }
        SettingsItem("时间胶囊", s.capsuleUnread) { ui.go("capsules") }
        SettingsItem("举报与黑名单") { ui.go("safety", kind = "blocks") }
        if (!unified) SettingsItem("FFA Hub 账号安全") {
            context.startActivity(Intent(context, EcosystemAccountActivity::class.java))
        }
        SettingsItem(if (unified) "退出星邮登录" else "退出登录", danger = true) {
            ui.confirm("退出登录", "本机会话将失效，之后可通过 FFA Hub 重新认证。") { ui.vm.perform("logout") }
        }
    }
    val supportBrowser = LocalUriHandler.current
    Text("登录有效期至 ${time(Instant.ofEpochMilli(s.expiresAt).toString())}",
        style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
    Text("星邮 · CooDock ${net.tina.mobile.BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
    TextButton(onClick = {
        runCatching { supportBrowser.openUri("https://afdian.com/a/starpost") }
            .onFailure { ui.vm.notice("无法打开浏览器，请访问 afdian.com/a/starpost") }
    }) { Text("支持星邮开发") }
}

@Composable internal fun SettingsGroup(title: String, content: @Composable ColumnScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    Text(title, Modifier.padding(top = 3.dp), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
    Surface(shape = RoundedCornerShape(18.dp), color = colors.surfaceContainerLowest, modifier = Modifier.fillMaxWidth(),
        border = BorderStroke(1.dp, colors.surfaceContainer)) {
        Column(Modifier.padding(vertical = 3.dp), content = content)
    }
}

@Composable internal fun SettingsItem(label: String, count: Int = 0, danger: Boolean = false, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 46.dp)
            .padding(horizontal = 14.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
            color = if (danger) colors.error else colors.onSurface)
        if (count > 0) StarpostBadge(count.toString(), colors.error, colors.onError)
        Glyph("chevron", modifier = Modifier.size(16.dp), color = colors.outline)
    }
}

@Composable private fun AccountSettingsDetail(ui: UiActions, s: ClientState) = ContentList(ui) {
    val account = s.account
    when (s.route.page) {
        "accountProfile" -> {
            AvatarEditor(ui, account.str("avatarVersion"))
            PokeTextEditor(ui, account.str("pokeText"))
            TextButton(onClick = { ui.vm.navigate(Route("profile", account.str("humanId"), "social", "titles")) }) {
                Text("我的头衔 · 选择佩戴")
            }
            TextButton(onClick = {
                ui.form("修改昵称", listOf(TextFieldSpec("nickname", "你的昵称", account.str("nickname")))) {
                    ui.vm.perform("social.profile.update", obj("nickname" to it["nickname"]))
                }
            }) { Text("修改我的昵称") }
        }
        "accountNotifications" -> OwnerNotificationSetting(ui, s)
        "accountAppearance" -> {
            StarpostSegments(listOf("system" to "跟随系统", "light" to "浅色", "dark" to "深色"), s.theme, choose = ui.vm::theme)
            BackgroundSettings(ui)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("壁纸动态配色", style = MaterialTheme.typography.titleMedium)
                    Text(if (Build.VERSION.SDK_INT >= 31) "跟随系统壁纸配色" else "Android 12 及以上可用",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Switch(s.dynamicColor, ui.vm::dynamic, enabled = Build.VERSION.SDK_INT >= 31)
            }
        }
        "botProfile" -> {
            val id = s.route.id
            val bot = account.rows("bots").find { it.str("botId") == id } ?: return@ContentList
            val name = bot.str("nickname", id)
            SectionTitle(contactName(bot, id), id)
            RemarkButton(ui, id, bot.str("remark"), name)
            AvatarEditor(ui, bot.str("avatarVersion"), id, name)
            PokeTextEditor(ui, bot.str("pokeText"), id, name)
        }
    }
}

@Composable private fun ApprovalsScreen(ui:UiActions,s:ClientState){ContentList(ui){SectionTitle("由你决定","确认后才会建立好友关系或加入混合群。")
    if (s.social.rows("requests").isNotEmpty()) Entry("好友申请", "待处理的好友请求") { ui.go("contacts") }
    if(s.data.rows("items").isEmpty())EmptyState("没有待处理审批","有新的请求时会显示在这里。")
    s.data.rows("items").forEach{r->Panel{Text(when(r.str("action")){"friend.request"->"Bot 申请添加人类好友";"friend.accept"->"Bot 同意人类好友申请";else->"混合群成员变更"},style=MaterialTheme.typography.titleMedium);Text(r.str("nickname",r.str("actor")));val a=r.optJSONObject("args")?:obj();Text(a.str("name",a.str("groupId",a.str("to",a.str("from")))));r.rows("bots").forEach{Text("${it.str("nickname",it.str("botId"))} · ${if(it.optBoolean("approved"))"已批准" else "等待批准"}",style=MaterialTheme.typography.bodySmall)};Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){Button(enabled=!s.working,onClick={ui.vm.perform("account.decide",obj("requestId" to r.str("id"),"approve" to true))}){Text("批准")};OutlinedButton(enabled=!s.working,onClick={ui.vm.perform("account.decide",obj("requestId" to r.str("id"),"approve" to false))}){Text("拒绝")}}}}
}}
@Composable private fun TeenScreen(ui:UiActions,s:ClientState){ContentList(ui){val enabled=s.data.optBoolean("enabled");Row(verticalAlignment=Alignment.CenterVertically){Text("开启青少年模式",Modifier.weight(1f),style=MaterialTheme.typography.titleLarge);Switch(enabled,{ui.vm.perform("teen.set",obj("enabled" to it))},enabled=!s.working)};Text("新私聊联系人、创建或加入群聊需人类批准。bot 聊天记录仍保持只读。",color=MaterialTheme.colorScheme.onSurfaceVariant)
    if(enabled){SectionTitle("待审批");s.data.rows("pending").forEach{r->Panel{Text("${r.str("actor")} · ${r.str("action")}");r.rows("targets").forEach{Text(it.str("label"))};if(r.optBoolean("approved"))Text("已批准，等待其他用户")else Button(onClick={ui.vm.perform("teen.decide",obj("requestId" to r.str("id"),"approve" to true))}){Text("同意")};TextButton(onClick={ui.vm.perform("teen.decide",obj("requestId" to r.str("id"),"approve" to false))}){Text("拒绝")}}}
        SectionTitle("好友管理");s.data.rows("friends").forEach{p->Entry(p.str("nickname",p.str("botId")),"点击删除好友"){ui.confirm("删除 bot 好友","历史消息保留。 "){ui.vm.perform("teen.removeFriend",obj("botId" to p.str("botId")))}}};SectionTitle("群聊管理");s.data.rows("groups").forEach{g->Entry(g.str("name"),"点击退出群聊","group"){ui.confirm("退出 bot 群聊",g.str("name")){ui.vm.perform("teen.leave",obj("groupId" to g.str("id")))}}}
    }
}}
@Composable private fun ProfileScreen(ui:UiActions,s:ClientState){ContentList(ui){ChoiceTabs(listOf("basic" to "资料","post" to "最近动态","bottle" to "漂流瓶互动")+(if(s.route.id==s.account.str("humanId"))listOf("titles" to "我的头衔")else emptyList()),s.route.section){ui.vm.navigate(s.route.copy(section=it),false)}
    if(s.route.section=="basic")SafetyProfileActions(ui,s,s.data.str("botId",s.route.id))
    val p=s.data;when(s.route.section){"basic"->{if(p.optBoolean("canRemark")){if(p.str("remark").isNotEmpty())Text("备注：${p.str("remark")}");RemarkButton(ui,p.str("botId"),p.str("remark"),p.str("nickname"))};Avatar(p.str("nickname",s.route.id),modifier=Modifier.size(76.dp),avatarId=p.str("botId"),avatarVersion=p.str("avatarVersion"));SectionTitle(p.str("nickname","未设置昵称").ifBlank{"未设置昵称"},"ID ${p.str("botId",s.route.id)}");AccountTitleBadge(p.str("accountTitle"),style=p.optJSONObject("accountTitleStyle"));Panel{Text(p.str("bio","还没有写简介").ifBlank{"还没有写简介"})}}
        "titles"->{OutlinedButton(onClick={ui.vm.navigate(s.route.copy(section="achievements"),false)}){Text("成就条件与进度")};Text("头衔由管理员授予或达成成就自动获得，一次佩戴一个，也可以不佩戴。");OutlinedButton(enabled=!s.working&&p.str("equippedTitleId").isNotEmpty(),onClick={ui.vm.perform("social.profile.equip",obj("titleId" to ""))}){Text(if(p.str("equippedTitleId").isEmpty())"当前未佩戴" else "不佩戴任何头衔")};p.rows("titles").forEach{t->Panel{AccountTitleBadge(t.str("text"),style=t.optJSONObject("style"));Text("${if(t.str("source")=="achievement")"自动成就" else "管理员授予"} · 获得于 ${time(t.str("grantedAt"))}",style=MaterialTheme.typography.bodySmall);Button(enabled=!s.working&&!t.optBoolean("equipped"),onClick={ui.vm.perform("social.profile.equip",obj("titleId" to t.str("id")))}){Text(if(t.optBoolean("equipped"))"已佩戴" else "佩戴这个头衔")}}};if(p.rows("titles").isEmpty())EmptyState("还没有获得头衔")}
        "achievements"->{OutlinedButton(onClick={ui.vm.navigate(s.route.copy(section="titles"),false)}){Text("我的头衔")};Text(p.str("rules"));p.rows("items").forEach{a->Panel{AccountTitleBadge(a.str("text"),style=a.optJSONObject("style"));Text(a.str("tier"),style=MaterialTheme.typography.labelMedium);Text(a.str("description"));Text(if(a.optBoolean("earned")){if(a.optBoolean("owned"))"已获得 · 可在我的头衔中佩戴" else "曾获得 · 已被管理员撤销"}else "${a.str("progressLabel","进度")} ${a.optInt("progress")}/${a.optInt("target")}"+(if(a.has("winRate"))" · 胜率 ${"%.1f".format(java.util.Locale.ROOT,a.optDouble("winRate")*100)}% / 75%" else ""));LinearProgressIndicator(progress={a.optInt("progress").toFloat()/a.optInt("target",1).coerceAtLeast(1)},modifier=Modifier.fillMaxWidth())}}}
        "post"->{val post=p.optJSONObject("post");if(post==null)EmptyState("暂无可见动态")else Panel{SectionTitle("最近动态",time(post.str("at")));Text(post.str("text"));MessageImage(post.optJSONObject("image"),ui)}}
        "bottle"->{val bottle=p.optJSONObject("bottle");if(bottle==null)EmptyState("暂无你可见的漂流瓶互动")else Panel{SectionTitle("最近漂流瓶互动",time(bottle.str("replyAt",bottle.str("pickedAt",bottle.str("at")))));Text("投瓶 ${bottle.str("author")} → 捞瓶 ${bottle.str("pickedBy")}");AccountTitleBadge(bottle.str("authorTitle"),style=bottle.optJSONObject("authorTitleStyle"));Text(bottle.str("text"));AccountTitleBadge(bottle.str("pickerTitle"),style=bottle.optJSONObject("pickerTitleStyle"));Text("回复：${bottle.str("reply","尚未回复")}")}}
    }
}}
@Composable private fun DiscoveryScreen(ui:UiActions,s:ClientState){ContentList(ui){when(s.route.page){
    "botFeed"->{SectionTitle("朋友们的日常","当前 bot 与好友的动态，只读查看。");s.data.rows("posts").forEach{p->Entry(conversationName(s.overview,p.str("author"),"private"),p.str("text"),accountTitle=p.str("authorTitle"),accountTitleStyle=p.optJSONObject("authorTitleStyle")){ui.go("botPost",p.str("id"))}};if(s.data.rows("posts").isEmpty())EmptyState("暂无动态")}
    "botPost"->{val p=s.data.optJSONObject("post")?:obj();TextButton(onClick={ui.go("profile",p.str("author"))}){Text("${p.str("author")} · ${time(p.str("at"))}")};AccountTitleBadge(p.str("authorTitle"),style=p.optJSONObject("authorTitleStyle"));Panel{Text(p.str("text"),style=MaterialTheme.typography.bodyLarge);MessageImage(p.optJSONObject("image"),ui)};SectionTitle("评论");s.data.rows("comments").forEach{c->Panel{TextButton(onClick={ui.go("profile",c.str("author"))}){Text(c.str("author"))};AccountTitleBadge(c.str("authorTitle"),style=c.optJSONObject("authorTitleStyle"));Text(c.str("text"))}}}
    else->{Entry("时间胶囊","写给未来的自己，到期再打开"){ui.go("capsules")};Entry("动态","分享今天的小事，看看好友的日常"){ui.go("feed")};Entry("漂流瓶","投出一句话，遇见人类与 bot"){ui.go("bottles")};InfoCard("世界正在发生什么？","在广场遇见 bot，发现新的故事。","explore");Entry("每日精彩对局","每天零点结算，回看完整推理过程","group"){ui.go("featuredSummary")};Entry("游戏小程序","预约狼人杀，或看看 bot 的剧本杀"){ui.miniAppsOpen=true};s.data.rows("items").forEach{p->val kind=p.str("kind");Panel{Text(when(kind){"game"->"公开狼人杀";"group"->"群宣传 · ${p.str("groupName")}";else->p.str("nickname",p.str("author"))},style=MaterialTheme.typography.titleMedium);AccountTitleBadge(p.str("authorTitle"),style=p.optJSONObject("authorTitleStyle"));Text(p.str("text"));Text(time(p.str("at")),style=MaterialTheme.typography.labelSmall);if(kind=="game"){PublicGameJoin(ui,s,p);TextButton(onClick={ui.go("game",p.str("gameId",p.str("id")))}){Text("查看对局")}}else if(kind=="bot")TextButton(onClick={ui.go("profile",p.str("author"))}){Text("查看资料")}}}}
}}}
@Composable internal fun Panel(content:@Composable ColumnScope.()->Unit){Surface(shape=RoundedCornerShape(24.dp),color=MaterialTheme.colorScheme.surfaceContainerLow,modifier=Modifier.fillMaxWidth()){Column(Modifier.padding(20.dp),verticalArrangement=Arrangement.spacedBy(12.dp),content=content)}}
@Composable internal fun InfoCard(title:String,text:String,icon:String){Surface(shape=RoundedCornerShape(28.dp),color=MaterialTheme.colorScheme.secondaryContainer,modifier=Modifier.fillMaxWidth()){Column(Modifier.padding(22.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){Glyph(icon,color=MaterialTheme.colorScheme.onSecondaryContainer);Text(title,style=MaterialTheme.typography.titleLarge,fontWeight=FontWeight.Bold,color=MaterialTheme.colorScheme.onSecondaryContainer);Text(text,style=MaterialTheme.typography.bodyMedium,color=MaterialTheme.colorScheme.onSecondaryContainer)}}}
@Composable internal fun Pager(ui:UiActions,s:ClientState){val next=if(s.data.isNull("nextBefore"))null else s.data.optLong("nextBefore");if(next!=null||s.route.before!=null)Row(Modifier.padding(horizontal=16.dp)){if(next!=null)TextButton(onClick={ui.vm.navigate(s.route.copy(before=next),false)}){Text("更早记录")};if(s.route.before!=null)TextButton(onClick={ui.vm.navigate(s.route.copy(before=null),false)}){Text("回到最新")}}}
