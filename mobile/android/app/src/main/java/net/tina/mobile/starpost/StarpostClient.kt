package net.tina.mobile.starpost

import android.app.Application
import net.tina.mobile.FfaHubAuthDriver
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant

internal fun obj(vararg values: Pair<String, Any?>) = JSONObject().apply { values.forEach { (k,v) -> put(k, v ?: JSONObject.NULL) } }
internal fun JSONObject.rows(key: String) = optJSONArray(key)?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) } } ?: emptyList()
internal fun JSONObject.str(key: String, fallback: String = "") = if (isNull(key)) fallback else optString(key, fallback)
internal fun JSONObject.strings(key: String) = optJSONArray(key)?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
internal data class Route(val page: String = "social", val id: String = "", val kind: String = "private", val section: String = "basic", val before: Long? = null, val cursor: String? = null)
internal data class CommunityDraft(var text: String = "", var image: JSONObject? = null)
internal data class ClientState(
    val starting: Boolean = true, val signedIn: Boolean = false, val account: JSONObject = obj(),
    val route: Route = Route(), val data: JSONObject = obj(), val overview: JSONObject = obj(), val social: JSONObject = obj(),
    val loading: Boolean = false, val working: Boolean = false, val error: String = "", val notice: String = "",
    val capsuleUnread: Int = 0, val theme: String = "system", val dynamicColor: Boolean = false, val activeGame: String = "", val expiresAt: Long = 0
)
internal class ApiError(val status: Int, message: String): IOException(message)
internal class ConnectionFailure(cause: IOException): IOException(cause)

internal fun validServer(value: String) = runCatching { val u=URL(value); u.protocol=="https" && u.host.isNotBlank() && u.userInfo==null && u.query==null && u.ref==null && u.path in listOf("", "/") }.getOrDefault(false)

internal fun mobileRequest(base: String, path: String, body: JSONObject, token: String?): JSONObject {
    require(validServer(base)) { "服务器地址须为 HTTPS" }
    val c=URL(base+path).openConnection() as HttpURLConnection
    c.connectTimeout=15000;c.readTimeout=30000;c.instanceFollowRedirects=false;c.requestMethod="POST";c.doOutput=true;c.setRequestProperty("Content-Type","application/json")
    if(token != null)c.setRequestProperty("Authorization","Bearer $token")
    try {
        val bytes=body.toString().toByteArray(Charsets.UTF_8);c.setFixedLengthStreamingMode(bytes.size)
        try { c.connect() } catch(e: IOException) { throw ConnectionFailure(e) }
        // Never retry a request after body transmission: sends must not be duplicated.
        c.outputStream.use { it.write(bytes) }
        val status=c.responseCode
        val stream=if(status>=400)c.errorStream else c.inputStream
        val raw=stream?.use { input -> val out=java.io.ByteArrayOutputStream();val block=ByteArray(8192);while(true){val n=input.read(block);if(n<0)break;out.write(block,0,n);if(out.size()>30*1024*1024)throw IOException("内容过大，请分批查看")};out.toString("UTF-8") } ?: ""
        val result=runCatching { JSONObject(raw) }.getOrElse { throw IOException("服务器响应异常，请稍后重试") }
        if(status!=200 || !result.optBoolean("ok"))throw ApiError(status,result.str("error","请求失败"))
        return result.optJSONObject("result") ?: obj("items" to result.optJSONArray("result"))
    } finally { c.disconnect() }
}
/** Keeps the existing encrypted session format, app ID and sticker directory for upgrades. */
internal class StarpostClient(app: Application): AndroidViewModel(app) {
    private val sessions = SessionStore(app)
    private val preferences = app.getSharedPreferences("starpost-native-appearance", 0)
    private fun clearAccountData() {
        backStack.clear()
        avatarCache.clear()
        drafts.clear()
        communityDrafts.clear()
        capsuleDrafts.clear()
        draftMentions.clear()
        reminded.clear()
        lastCapsuleCheck = 0L
        capsuleReminder = ""
        attachment = null
    }
    private val network = Mutex()
    private var server = "https://starpost.com.cn"
    private var token = ""
    @Volatile private var sessionEpoch = 0
    var unifiedShell = false
    var ownerNavigator: ((String, String, String, () -> Boolean) -> Unit)? = null
    fun openOwnerConversation(botId: String = state.value.account.str("botId")) {
        val account = state.value.account; val human = account.str("humanId"); val epoch = sessionEpoch
        if (!sessions.isCurrent() || human.isEmpty() || !account.rows("bots").any { it.str("botId") == botId }) { notice("请先确认星邮账号拥有这只 Bot"); return }
        val selectedServer = server
        ownerNavigator?.invoke(selectedServer, human, botId) { epoch == sessionEpoch && sessions.isCurrent() && server == selectedServer && state.value.account.str("humanId") == human }
            ?: notice("拥有者对话入口尚未连接")
    }
    private var pollJob: Job? = null
    private val reminded = mutableSetOf<String>()
    private val backStack = mutableListOf<Route>()
    private val mutable = MutableStateFlow(ClientState(theme = preferences.getString("theme", "system") ?: "system", dynamicColor = preferences.getBoolean("dynamic", false)))
    val state = mutable.asStateFlow()
    private val library = StickerLibrary(File(app.filesDir, "starpost/sticker-favorites"))
    private val draftMentions = mutableMapOf<String,Map<String,String>>()
    private val drafts = mutableMapOf<String, String>()
    private val capsuleDrafts = mutableMapOf<String, CapsuleDraft>()
    private fun accountKey() = "$server:${net.tina.mobile.OwnerConversationBridge.scopeStamp(getApplication())}:${state.value.account.str("humanId")}"
    fun capsuleDraft() = capsuleDrafts.getOrPut(accountKey()){CapsuleDraft()}
    private var lastCapsuleCheck = 0L
    private var capsuleReminder = ""
    private val communityDrafts = mutableMapOf<String, CommunityDraft>()
    fun communityDraft(key: String) = communityDrafts.getOrPut("${accountKey()}:$key") { CommunityDraft() }
    internal var attachment: JSONObject? = null
    internal val draftKey get() = "${server}:${net.tina.mobile.OwnerConversationBridge.scopeStamp(getApplication())}:${state.value.account.str("humanId")}:${state.value.account.str("botId")}:${state.value.route.page}:${state.value.route.kind}:${state.value.route.id}"
    fun draft() = drafts[draftKey] ?: ""
    fun draft(value: String) { drafts[draftKey] = value;draftMentions[draftKey]=draftMentions[draftKey].orEmpty().filterValues{value.contains("@$it ")} }
    fun mention(id:String,label:String) { draftMentions[draftKey]=draftMentions[draftKey].orEmpty()+(id to label) }
    fun mentionIds(text:String)=draftMentions[draftKey].orEmpty().filterValues{text.contains("@$it ")}.keys.toList()
    fun theme(value: String) { if (value !in listOf("system", "light", "dark")) return; preferences.edit().putString("theme",value).apply(); mutable.update { it.copy(theme=value) } }
    fun dynamic(value: Boolean) { preferences.edit().putBoolean("dynamic",value).apply(); mutable.update { it.copy(dynamicColor=value) } }
    fun notice(value: String) { mutable.update { it.copy(notice=value) } }
    fun clearNotice() { mutable.update { it.copy(notice="") } }
    init {
        FfaHubAuthDriver.install(app)
        viewModelScope.launch {
            val epoch = sessionEpoch
            val saved = withContext(Dispatchers.IO) { runCatching { JSONObject(sessions.load()) }.getOrNull() }
            requireCurrent(epoch)
            if (saved != null && saved.optLong("expiresAt") > System.currentTimeMillis() && validServer(saved.str("server"))) {
                server=saved.str("server");token=saved.str("token")
                mutable.update { it.copy(expiresAt=saved.optLong("expiresAt"), signedIn=true) }
                start()
            } else expire()
        }
    }
    fun reloadHostSession() {
        val changed = sessions.rebindCurrent()
        if (changed) {
            sessionEpoch++; viewModelScope.coroutineContext.cancelChildren(); ownerAlerts.disable(); pollJob = null
            token = ""
            resetAccountState(starting = true)
        } else if (state.value.starting) return
        val epoch = sessionEpoch
        viewModelScope.launch {
            val saved = withContext(Dispatchers.IO) { runCatching { JSONObject(sessions.load()) }.getOrNull() }
            requireCurrent(epoch)
            if (!changed && saved == null && token.isEmpty() && !state.value.signedIn) return@launch
            if (!changed && saved != null && saved.str("token") == token && saved.str("server") == server && saved.optLong("expiresAt") > System.currentTimeMillis()) return@launch
            ownerAlerts.disable(); pollJob?.cancel(); sessionEpoch++
            if (saved == null || saved.optLong("expiresAt") <= System.currentTimeMillis() || !validServer(saved.str("server"))) { expire(); return@launch }
            server=saved.str("server"); token=saved.str("token")
            resetAccountState(starting = true, expiresAt = saved.optLong("expiresAt"))
            start(); foreground(true)
        }
    }
    private val reloadQueued = java.util.concurrent.atomic.AtomicBoolean(false)
    private fun scheduleHostReload() {
        if (reloadQueued.compareAndSet(false,true)) android.os.Handler(android.os.Looper.getMainLooper()).post {
            reloadQueued.set(false);reloadHostSession()
        }
    }
    private fun requireCurrent(epoch: Int) {
        if (!sessions.isCurrent()) { scheduleHostReload(); throw CancellationException("Host service account changed") }
        if (epoch != sessionEpoch) throw CancellationException("Host account or connection changed")
    }
    private suspend fun saveSession() {
        val epoch = sessionEpoch
        val ticket = sessions.ticket()
        val value = obj("server" to server,"token" to token,"botId" to state.value.account.str("botId"),"expiresAt" to state.value.expiresAt,"humanId" to state.value.account.str("humanId")).toString()
        withContext(Dispatchers.IO) {
            synchronized(sessions) {
                requireCurrent(epoch)
                if (!sessions.isCurrent(ticket)) throw CancellationException("Starpost account changed")
                try { sessions.save(value) } catch(error:IllegalStateException) { requireCurrent(epoch);throw error }
            }
        }
    }
    private val ownerAlerts get() = OwnerAlerts(getApplication())

    fun enableOwnerAlerts() {
        if (state.value.working) return
        val epoch = sessionEpoch
        mutable.update { it.copy(working = true) }
        viewModelScope.launch {
            try {
                val baseline = rpc("owner.notifications",obj("includeChats" to true))
                if (epoch == sessionEpoch) {
                    ownerAlerts.enable(token,baseline.optJSONObject("cursors")?:obj(),baseline.optLong("cursor",-1))
                }
            } catch (e: Exception) {
                if (epoch == sessionEpoch) handle(e)
            } finally { if (epoch == sessionEpoch && sessions.isCurrent()) mutable.update { it.copy(working = false) } }
        }
    }

    fun openOwnerAlert(subscription: String, botId: String) {
        if (!ownerAlerts.matches(subscription, token) || state.value.activeGame.isNotEmpty()) return
        if (!Regex("[0-9]{5,12}").matches(botId)) return
        openOwnerConversation(botId)
    }
    fun openChatAlert(subscription:String,kind:String,target:String){
        if(!ownerAlerts.matches(subscription,token)||state.value.activeGame.isNotEmpty())return
        if(kind=="owner")openOwnerAlert(subscription,target)
        else if(kind in listOf("group","private") && target.length in 1..100)navigate(Route("socialHistory",target,kind))
    }

    private fun expire() {
        if (!sessions.clear()) { scheduleHostReload(); return }
        ownerAlerts.disable()
        sessionEpoch++; token=""
        resetAccountState(starting = false)
    }

    private fun resetAccountState(starting: Boolean, expiresAt: Long = 0) {
        val current = state.value.route
        val root = if (unifiedShell) {
            (backStack + current).lastOrNull { it.rootPage() in shellRootPages } ?: Route()
        } else Route()
        clearAccountData()
        val route = if (unifiedShell && current.page == "me") current.also { backStack.add(root) } else root
        mutable.update { ClientState(starting = starting, signedIn = expiresAt > 0, expiresAt = expiresAt,
            route = route, theme = it.theme, dynamicColor = it.dynamicColor) }
    }
    private suspend fun request(path: String, body: JSONObject, auth: Boolean = true): JSONObject {
        val epoch = sessionEpoch; val selected = server; val selectedToken = token; val ticket = sessions.ticket()
        return network.withLock {
            requireCurrent(epoch); if (!sessions.isCurrent(ticket)) throw CancellationException("Obsolete host receipt")
            withContext(Dispatchers.IO) {
                try {
                    requireCurrent(epoch); if (!sessions.isCurrent(ticket)) throw CancellationException("Obsolete host receipt")
                    if(auth && (selectedToken.isEmpty() || state.value.expiresAt <= System.currentTimeMillis())) throw ApiError(401,"登录已过期，请重新登录")
                    val result = try { mobileRequest(selected,path,body,selectedToken.takeIf { auth }) }
                    catch(e: ConnectionFailure) {
                        requireCurrent(epoch)
                        if(selected!="https://starpost.com.cn") throw IOException("无法连接服务器，请检查网络")
                        val fallback = mobileRequest("https://8.148.13.225",path,body,selectedToken.takeIf { auth })
                        requireCurrent(epoch)
                        server="https://8.148.13.225";if(token.isNotEmpty())saveSession()
                        notice("已连接备用服务器");fallback
                    }
                    currentCoroutineContext().ensureActive(); requireCurrent(epoch)
                    if (!sessions.isCurrent(ticket)) throw CancellationException("Obsolete host receipt")
                    result
                } catch(error:Exception) {
                    // An old 401 or timeout must not clear or modify a newly installed service login.
                    requireCurrent(epoch)
                    if (!sessions.isCurrent(ticket)) throw CancellationException("Obsolete host failure")
                    throw error
                }
            }
        }
    }
    private val avatarCache = linkedMapOf<String, android.graphics.Bitmap?>()
    private val avatarLock = Mutex()
    internal suspend fun avatar(id:String,version:String):android.graphics.Bitmap? = avatarLock.withLock {
        val epoch=sessionEpoch;val key="$epoch:${state.value.account.str("botId")}:$id:$version"
        if(avatarCache.containsKey(key))return@withLock avatarCache[key]
        try {
            val args=obj("botId" to id,"section" to "avatar")
            val result=try{rpc("social.profile",args)}catch(e:ApiError){if(e.status==403)rpc("profile",args)else throw e}
            val image=result.optJSONObject("image")
            val bitmap=withContext(Dispatchers.Default){
                val data=image?.str("base64")?:""
                if(data.isEmpty()||data.length>174764||result.str("avatarVersion")!=version)null else {
                    val bytes=android.util.Base64.decode(data,android.util.Base64.DEFAULT)
                    val bounds=android.graphics.BitmapFactory.Options().apply{inJustDecodeBounds=true}
                    android.graphics.BitmapFactory.decodeByteArray(bytes,0,bytes.size,bounds)
                    if(bounds.outWidth !in 1..512||bounds.outHeight !in 1..512)null else android.graphics.BitmapFactory.decodeByteArray(bytes,0,bytes.size)
                }
            }
            if(epoch!=sessionEpoch)return@withLock null
            if(avatarCache.size>=64)avatarCache.remove(avatarCache.keys.first())
            avatarCache[key]=bitmap;bitmap
        }catch(e:CancellationException){throw e}catch(e:Exception){null}
    }
    private suspend fun rpc(action: String,args: JSONObject = obj())=request("/mobile/rpc",obj("action" to action,"args" to args))
    private suspend fun handle(error: Throwable,allowExpiry:Boolean=true) {
        if(error is CancellationException)throw error
        if(error is ApiError && error.status==401 && allowExpiry){expire();notice("登录已过期，请重新登录")}
        else if(error is ApiError && error.status==423){checkGame()}
        else mutable.update { it.copy(error=error.message ?: "暂时无法连接，请重试",starting=false,loading=false) }
    }
    private suspend fun start() {
        try {
            val account=rpc("account.info")
            mutable.update { it.copy(account=account,starting=false,signedIn=true,error="") }
            saveSession()
            if(!account.optBoolean("needsEmail")){checkGame();refreshNow();checkCapsules()}
        }catch(e:Exception){handle(e)}
    }
    fun retryStart() { viewModelScope.launch { mutable.update { it.copy(starting=true,error="") };start() } }
    fun navigateRoot(route: Route) {
        backStack.clear()
        navigate(route, push = false)
    }

    fun navigate(route: Route,push:Boolean=true) {
        if (route.page == "owner") { openOwnerConversation(); return }
        val active=state.value.activeGame
        if(active.isNotEmpty() && route.page!="humanRoom"){notice("对局期间请使用游戏聊天室");return}
        if(push && state.value.route!=route)backStack.add(state.value.route)
        attachment=null
        mutable.update { it.copy(route=route,data=obj(),loading=true,error="") }
        refresh()
    }
    fun back():Boolean {
        if(state.value.activeGame.isNotEmpty()){notice("对局期间仅能使用游戏聊天室");return true}
        if(backStack.isEmpty())return false
        navigate(backStack.removeAt(backStack.lastIndex),false);return true
    }
    fun refresh() { viewModelScope.launch { refreshNow() } }
    private suspend fun refreshNow(background:Boolean=false) {
        if(!state.value.signedIn||state.value.account.optBoolean("needsEmail"))return
        val route=state.value.route;val epoch=sessionEpoch
        if(!background)mutable.update{it.copy(loading=true,error="")}
        try {
            val cursor=obj("before" to route.before)
            if(route.page=="socialHistory" && state.value.social.length()==0){
                val overview=rpc("social.overview");if(epoch!=sessionEpoch)return
                mutable.update{it.copy(social=overview)}
            }
            val result=when(route.page){
                "social","contacts","groupCreate","invite"->rpc("social.overview").also { if(epoch==sessionEpoch)mutable.update { s->s.copy(social=it) } }
                "socialHistory","blockedHistory"->rpc("social.history",obj("kind" to route.kind,"target" to route.id,"limit" to 30,"before" to route.before))
                "safety"->rpc(if(route.kind=="reports")"safety.reports" else "safety.blocks",cursor).put("safety",rpc("safety.status"))
                "settings","me","myBot","accountProfile","botProfile"->{
                    val info=rpc("account.info")
                    if(epoch==sessionEpoch)mutable.update { s->s.copy(account=info) }
                    if(route.page in listOf("settings", "me") && state.value.social.length()==0){
                        val overview=runCatching { rpc("social.overview") }.getOrNull()
                        if(overview!=null && epoch==sessionEpoch)mutable.update { s->s.copy(social=overview) }
                    }
                    info
                }
                "approvals"->rpc("account.approvals")
                "teen"->rpc("teen.status")
                "owner"->obj() // Owner navigation is delivered to the host; no second history stream.
                "chats","botFeed"->rpc("overview").also { if(epoch==sessionEpoch)mutable.update { s->s.copy(overview=it) } }
                "feed"->rpc("social.post.list",cursor)
                "post"->rpc("social.post.read",obj("postId" to route.id,"before" to route.cursor))
                "bottles"->rpc("social.bottle.list",obj("scope" to if(route.kind=="thrown")"thrown" else "picked","before" to route.before))
                "bottle"->rpc("social.bottle.read",obj("bottleId" to route.id))
                "capsules"->rpc("capsule.list",cursor)
                "capsule"->rpc("capsule.read",obj("capsuleId" to route.id))
                "history"->rpc("history",obj("kind" to route.kind,"target" to route.id,"before" to route.before))
                "botPost"->rpc("post",obj("postId" to route.id))
                "gameRecord"->rpc("game.record",obj("botId" to route.id.ifBlank{state.value.account.str("humanId")},"section" to if(route.section=="basic")"record" else route.section))
                "profile"->rpc(if(route.kind=="social"||route.section in listOf("titles","achievements"))"social.profile" else "profile",obj("botId" to route.id,"section" to route.section))
                "square"->rpc("square")
                "featuredSummary"->rpc("featured")
                "featured"->rpc("featured.read",obj("gameId" to route.id,"before" to route.before))
                "games"->rpc("human.lobby")
                "botGames"->rpc("games",obj("scope" to route.kind,"before" to route.before))
                "game"->rpc("game",obj("gameId" to route.id,"before" to route.before))
                "humanReservation","humanRoom"->rpc("human.room",obj("gameId" to route.id,"before" to route.before))
                "gameInvite"->{val room=rpc("human.room",obj("gameId" to route.id));if(room.optJSONObject("game")?.optBoolean("canInvite")!=true)throw IOException("当前不能邀请，请确认已加入预约且尚未开局");rpc("social.overview")}
                else->obj()
            }
            if(epoch==sessionEpoch && route==state.value.route) {
                mutable.update { it.copy(data=result,loading=false,error="",capsuleUnread=if(route.page=="capsules")result.optInt("unread") else it.capsuleUnread) }
                if(route.page=="capsule"){lastCapsuleCheck=0;checkCapsules()}
            }
        }catch(e:Exception){if(epoch==sessionEpoch && route==state.value.route)handle(e)}
    }
    fun sendSticker(route:Route,image:JSONObject,address:String?=null) = sendChatPayload(route,obj("text" to "","image" to image),address,"表情包已发送")
    fun sendChatPayload(route:Route,payload:JSONObject,address:String?=null,noticeText:String="消息已发送",done:()->Unit={}) {
        if (route.page == "owner") { openOwnerConversation(); return }
        if(state.value.working||route.page != "socialHistory")return
        val epoch=sessionEpoch;mutable.update{it.copy(working=true,error="")}
        viewModelScope.launch{try{
            rpc("social.message.send",JSONObject(payload.toString()).put("kind",route.kind).put("target",route.id))
            if(epoch==sessionEpoch){done();notice(noticeText);refreshNow()}
        }catch(e:Exception){if(epoch == sessionEpoch && sessions.isCurrent())handle(e)}finally{if(epoch == sessionEpoch && sessions.isCurrent())mutable.update{it.copy(working=false)}}}
    }
    fun perform(action:String,args:JSONObject=obj(),next:Route?=null,done:(JSONObject)->Unit={}) {
        if (action in listOf("owner.send", "owner.poke", "owner.address", "owner.recall")) { openOwnerConversation(); return }
        if(state.value.working)return;val epoch=sessionEpoch
        mutable.update { it.copy(working=true,error="") }
        viewModelScope.launch {
            try {
                val result=rpc(action,args)
                if(epoch!=sessionEpoch)return@launch
                if(action=="logout"){expire();return@launch}
                done(result)
                if(action in listOf("account.select","account.bind","account.botAvatar","account.botPokeText","account.contactRemark","owner.address","human.profile","social.profile.update","social.profile.equip")){val info=rpc("account.info");requireCurrent(epoch);mutable.update{it.copy(account=info)};saveSession()}
                if(action=="account.contactRemark"){val contacts=rpc("social.overview");if(epoch==sessionEpoch)mutable.update{it.copy(social=contacts)}}
                if(result.optBoolean("pendingApproval"))notice("已提交，等待相关用户审批")
                else if(result.optBoolean("waitingForOthers"))notice("已批准，等待其他 bot 主人审批")
                if(action in listOf("human.join","human.match","human.schedule")){checkGame();if(state.value.activeGame.isNotEmpty())return@launch}
                if(next!=null)navigate(next)else refreshNow()
            }catch(e:Exception){if(epoch == sessionEpoch && sessions.isCurrent())handle(e)}finally{if(epoch == sessionEpoch && sessions.isCurrent())mutable.update{it.copy(working=false)}}
        }
    }
    fun query(action:String,args:JSONObject=obj(),silent:Boolean=true,done:(JSONObject)->Unit) {
        if(!state.value.signedIn||state.value.account.optBoolean("needsEmail"))return
        val epoch=sessionEpoch
        viewModelScope.launch {
            try {
                val result=rpc(action,args)
                if(epoch==sessionEpoch)done(result)
            } catch(e:CancellationException){throw e}
            catch(e:Exception){if(!silent && epoch==sessionEpoch && sessions.isCurrent())handle(e)}
        }
    }
    fun search(query:String,offset:Int,done:(List<JSONObject>)->Unit) {
        if(state.value.working)return;val epoch=sessionEpoch
        mutable.update{it.copy(working=true,error="")}
        viewModelScope.launch{try{val result=rpc("social.search",obj("query" to query,"offset" to offset));if(epoch==sessionEpoch)done(result.rows("items"))}catch(e:Exception){if(epoch == sessionEpoch && sessions.isCurrent())handle(e)}finally{if(epoch == sessionEpoch && sessions.isCurrent())mutable.update{it.copy(working=false)}}}
    }
    fun foreground(active:Boolean) {
        pollJob?.cancel();pollJob=null
        if(active)pollJob=viewModelScope.launch { while(isActive){delay(8000);if(!state.value.signedIn || state.value.working || state.value.account.optBoolean("needsEmail"))continue
            try { checkGame();checkCapsules();if(state.value.route.before==null && state.value.route.page in listOf("social","socialHistory","owner","humanRoom","humanReservation","game") && !(state.value.route.page=="game" && state.value.data.optJSONObject("game")?.str("status") in listOf("finished","closed","cancelled")))refreshNow(true) }catch(e:Exception){handle(e)}
        } }
    }
    private suspend fun checkCapsules() {
        val now=System.currentTimeMillis()
        if(state.value.activeGame.isNotEmpty() || now-lastCapsuleCheck<60000)return
        lastCapsuleCheck=now;val epoch=sessionEpoch
        try {
            val v=rpc("capsule.status");if(epoch!=sessionEpoch)return
            val changed=state.value.capsuleUnread!=v.optInt("unread")
            mutable.update{it.copy(capsuleUnread=v.optInt("unread"))}
            if(changed&&state.value.route.page=="capsules")refreshNow(true)
            val id=v.str("latestId")
            if(v.optInt("unread")>0 && id!=capsuleReminder){capsuleReminder=id;notice("有 ${v.optInt("unread")} 份时间胶囊到期，请到时间胶囊查看")}
        }catch(e:CancellationException){throw e}catch(_:Exception){/* Older relays must not interrupt chat. */}
    }
    private suspend fun checkGame() {
        val v=rpc("human.status");val active=v.str("activeGameId")
        if(active!=state.value.activeGame){mutable.update{it.copy(activeGame=active)};navigate(if(active.isEmpty())Route("games")else Route("humanRoom",active),false)}
        if(state.value.route.page=="games"&&active.isEmpty())mutable.update{it.copy(data=v)}
        for(g in v.rows("games")){val delta=runCatching { Instant.parse(g.str("scheduledAt")).toEpochMilli()-System.currentTimeMillis() }.getOrDefault(-1)
            if(g.optBoolean("participant")&&!g.optBoolean("checkedInSelf")&&g.str("status")=="scheduled"&&delta in 1..180000&&reminded.add(g.str("gameId")))notice("「${g.str("title")}」已到集合时间，请进入游戏报到")}
    }
    suspend fun favorites():List<File> = withContext(Dispatchers.IO){library.list()}
    suspend fun sticker(file:File):JSONObject=withContext(Dispatchers.IO){obj("mime" to StickerLibrary.mime(file),"base64" to android.util.Base64.encodeToString(library.read(file),android.util.Base64.NO_WRAP))}
    fun collect(image:JSONObject){viewModelScope.launch{try{withContext(Dispatchers.IO){library.save(android.util.Base64.decode(image.getString("base64"),android.util.Base64.DEFAULT),image.getString("mime"))};notice("已收藏到表情包")}catch(e:Exception){notice(e.message?:"收藏失败")}}}
}
