package net.tina.mobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.UUID

data class CooAgent(
    val id: String,
    val name: String,
    val subtitle: String,
    val online: Boolean,
    val kind: Kind,
    val endpoint: String = "",
) {
    enum class Kind { PRIMARY_HOST, SAVED_HOST, CLOUD_BOT, PRIVATE_SESSION }
}

object CooAgentRegistry {
    private const val DEFAULT = "host:default"
    private const val CLOUD = "cloud:"
    private const val PRIVATE = "private:"
    private const val LEGACY_LOCAL = "local:coo"
    private const val ACTIVE = "active_host_id"
    private const val HOSTS = "hosts"

    private data class Host(
        val id: String, val name: String, val endpoint: String, val lan: String, val encryptedToken: String,
        val mainTarget: String = "remote_main", val relayDirect: String? = null,
    ) {
        fun agent(online: Boolean, subtitle: String) = CooAgent(
            id, name, subtitle, online,
            when {
                id.startsWith(CLOUD) || Settings.isCloudDockEndpoint(endpoint) -> CooAgent.Kind.CLOUD_BOT
                id == DEFAULT -> CooAgent.Kind.PRIMARY_HOST
                else -> CooAgent.Kind.SAVED_HOST
            },
            endpoint,
        )

        fun encode(): JSONObject = JSONObject().put("id", id).put("name", name).put("endpoint", endpoint)
            .put("lan", lan).put("token", encryptedToken).put("main_target", mainTarget).put("relay_direct", relayDirect)
    }

    private fun prefs(context: Context) = context.getSharedPreferences("coo_agent_profiles_v1", Context.MODE_PRIVATE)

    private fun hostId(context: Context) = prefs(context).getString(ACTIVE, DEFAULT) ?: DEFAULT

    private fun snapshot(settings: Settings, id: String, name: String = ""): Host {
        val endpoint = settings.remoteEndpoint()
        val relayDirect = settings.savedDirectEndpoint().takeIf { settings.hasPublicRelay() }
        val token = settings.savedDirectToken(relayDirect ?: endpoint)
        val defaultLabel = if (id == DEFAULT) settings.hostLabel() else ""
        return Host(id, name.ifBlank { defaultLabel.ifBlank { hostName(endpoint) } }, endpoint, settings.lanEndpoint(),
            if (token.isEmpty()) "" else Settings.encrypt(token), settings.mainTarget(), relayDirect)
    }

    private fun hostName(endpoint: String) = runCatching { URI(endpoint).host }.getOrNull() ?: "Coo 主机"

    private fun hosts(context: Context, settings: Settings): List<Host> {
        val saved = prefs(context).getString(HOSTS, null)
        if (saved == null) return listOf(snapshot(settings, DEFAULT)).also { saveHosts(context, it, DEFAULT) }
        val array = JSONArray(saved)
        return List(array.length()) {
            val row = array.getJSONObject(it)
            Host(row.getString("id"), row.getString("name"), row.getString("endpoint"), row.getString("lan"),
                row.getString("token"), row.getString("main_target"),
                if (row.isNull("relay_direct")) null else row.getString("relay_direct"))
        }
    }

    private fun saveHosts(context: Context, hosts: List<Host>, active: String) {
        val rows = JSONArray().also { array -> hosts.forEach { array.put(it.encode()) } }
        check(prefs(context).edit().putString(HOSTS, rows.toString()).putString(ACTIVE, active).commit()) {
            "设备档案未保存"
        }
    }

    @Synchronized
    fun list(context: Context, runtimeStatus: String): List<CooAgent> {
        val settings = Settings(context).managementSettings()
        val selected = activeId(context)
        val currentHost = hostId(context)
        val sessions = PrivateConversationSessions(context).list().map { entry ->
            val available = entry.available()
            CooAgent(PRIVATE + entry.id, entry.label,
                "${entry.subject} · ${if (available) "在线" else "需重新认证"}",
                available, CooAgent.Kind.PRIVATE_SESSION, entry.endpoint)
        }
        val rawHosts = hosts(context, settings).filterNot { it.id == LEGACY_LOCAL }
        val nonEmptyHosts = if (rawHosts.size > 1) {
            rawHosts.filterNot { it.id == DEFAULT && it.endpoint.isEmpty() && it.id != currentHost }
        } else rawHosts
        return nonEmptyHosts.map { saved ->
            val host = if (saved.id == currentHost) {
                val endpoint = settings.endpoint()
                val label = when {
                    Settings.isCloudDockEndpoint(endpoint) -> settings.hostLabel().ifBlank { saved.name.ifBlank { "Bot ${CooDockCloudClient.botIdFromEndpoint(endpoint)}" } }
                    saved.id == DEFAULT -> settings.hostLabel().ifBlank { hostName(endpoint) }
                    else -> saved.name
                }
                saved.copy(endpoint = endpoint, name = label)
            } else saved
            val cloudBotId = CooDockCloudClient.botIdFromEndpoint(host.endpoint)
            if (cloudBotId.isNotEmpty()) {
                val lan = CooDockLanDirect.isActive(cloudBotId)
                val cached = CooDockCloudClient.cachedSession(cloudBotId)
                val online = host.id == selected && (lan || cached?.ready == true || listOf("已连接", "直连", "在线").any { it in runtimeStatus })
                host.agent(online, when {
                    online && lan -> "局域网直连（自动）· Bot $cloudBotId"
                    online -> "阿里云通道 · Bot $cloudBotId"
                    cached != null && !cached.ready -> "等待电脑上线 · Bot $cloudBotId"
                    else -> "云端 Bot · $cloudBotId"
                })
            } else {
                val lan = host.id == selected && Settings.isLanReachable()
                val online = host.id == selected && host.endpoint.isNotEmpty() &&
                    (lan || listOf("已连接", "直连", "在线").any { it in runtimeStatus })
                host.agent(online, when {
                    online && lan -> "局域网直连"
                    online -> "在线"
                    host.endpoint.isEmpty() || host.id == selected -> "待连接"
                    else -> "未连接"
                })
            }
        } + sessions
    }

    fun activeId(context: Context): String = PrivateConversationSessions(context).selectedId()
        .takeIf(String::isNotEmpty)?.let { PRIVATE + it } ?: hostId(context)

    @Synchronized
    fun select(context: Context, id: String) {
        if (id.startsWith(PRIVATE)) {
            PrivateConversationSessions(context).select(id.removePrefix(PRIVATE))
            MobileRuntime.get(context).configurationChanged()
            return
        }
        val settings = Settings(context).managementSettings()
        val saved = hosts(context, settings)
        val host = saved.firstOrNull { it.id == id } ?: throw IllegalArgumentException("找不到该设备")
        activateHost(context, settings, saved, host)
    }

    @Synchronized
    fun addCloudBot(context: Context, botId: String, name: String = ""): CooAgent {
        val cleanId = CooDockCloudClient.normalizeBotId(botId) ?: throw IllegalArgumentException("请输入有效的 5-12 位数字 Bot ID")
        val endpoint = CooDockCloudClient.endpointForBot(cleanId)
        val label = name.trim().ifBlank { "Bot $cleanId" }
        val settings = Settings(context).managementSettings()
        val id = CLOUD + cleanId
        val host = Host(id, label, endpoint, "", "")
        val existing = hosts(context, settings).filterNot { it.id == id }
        activateHost(context, settings, existing + host, host)
        val lan = CooDockLanDirect.isActive(cleanId)
        val cached = CooDockCloudClient.cachedSession(cleanId)
        val online = lan || cached?.ready == true
        return host.agent(online, if (lan) "局域网直连（自动）· Bot $cleanId" else if (online) "阿里云通道 · Bot $cleanId" else "云端 Bot · $cleanId")
    }

    @Synchronized
    fun addPublicRelay(context: Context, relayKey: String, name: String = ""): CooAgent {
        val cleanKey = relayKey.trim()
        val settings = Settings(context).managementSettings()
        val savedDirect = settings.savedDirectEndpoint()
        settings.savePublicRelay(Settings.PUBLIC_RELAY_ORIGIN, cleanKey)
        val endpoint = settings.remoteEndpoint()
        val label = name.trim().ifBlank { "公网中转 Bot" }
        settings.hostLabel(label)
        val host = Host("host:${UUID.randomUUID()}", label, endpoint, "", "", "remote_main", savedDirect)
        val current = hostId(context)
        val profiles = hosts(context, settings).map {
            if (it.id == current) snapshot(settings, current, if (current == DEFAULT) "" else it.name) else it
        } + host
        saveHosts(context, profiles, host.id)
        MobileRuntime.get(context).configurationChanged()
        return host.agent(false, "公网中转")
    }

    @Synchronized
    fun addHost(context: Context, name: String, endpoint: String, lanEndpoint: String, token: String): CooAgent {
        val address = checkedEndpoint(endpoint)
        val lan = lanEndpoint.takeIf { it.isNotBlank() }?.let(::checkedEndpoint).orEmpty()
        require(token.isNotBlank()) { "请填写手机接入密钥" }
        val settings = Settings(context).managementSettings()
        val host = Host("host:${UUID.randomUUID()}", name.trim().ifBlank { hostName(address) }, address, lan,
            Settings.encrypt(token.trim()))
        activateHost(context, settings, hosts(context, settings) + host, host)
        return host.agent(false, "待连接")
    }

    private fun activateHost(context: Context, settings: Settings, saved: List<Host>, target: Host) {
        val current = hostId(context)
        if (target.id == current && target.id != LEGACY_LOCAL && !target.id.startsWith(CLOUD)) {
            PrivateConversationSessions(context).select("")
        } else {
            val profiles = saved.map {
                if (it.id == current && current != target.id) snapshot(settings, current, if (current == DEFAULT) "" else it.name) else it
            }
            val cloudBotId = CooDockCloudClient.botIdFromEndpoint(target.endpoint)
            if (cloudBotId.isNotEmpty()) {
                PrivateConversationSessions(context).select("")
                settings.saveCloudBot(cloudBotId, target.name)
                Settings.setLanReachable(CooDockLanDirect.isActive(cloudBotId))
                saveHosts(context, profiles, target.id)
            } else {
                val token = Settings.decrypt(target.encryptedToken)
                val relay = target.relayDirect
                val connection = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
                if (relay != null) check(target.endpoint == settings.worldChatRelayConnection()?.endpoint) { "请重新连接公网中转" }
                PrivateConversationSessions(context).select("")
                if (relay == null && token.isNotEmpty()) {
                    settings.save(target.endpoint, token)
                } else {
                    check(connection.edit().putString("endpoint", target.endpoint)
                        .putString("direct_endpoint", relay ?: target.endpoint)
                        .putString("token", target.encryptedToken).commit()) { "连接设置未保存" }
                }
                settings.lanEndpoint(target.lan)
                if (settings.mainTarget() != target.mainTarget) settings.mainTarget(target.mainTarget)
                Settings.setLanReachable(false)
                saveHosts(context, profiles, target.id)
            }
        }
        MobileRuntime.get(context).configurationChanged()
    }

    private fun checkedEndpoint(value: String): String {
        val clean = value.trim().trimEnd('/')
        val url = runCatching { URI(clean) }.getOrNull()
        require(url != null && url.scheme in listOf("http", "https") && url.host != null &&
            url.userInfo == null && url.query == null && url.fragment == null &&
            !Settings.isPublicRelayEndpoint(clean) && !Settings.isCloudDockEndpoint(clean) &&
            !PrivateConversationScope.isPrivate(clean)) { "请输入有效的 http(s) 服务地址" }
        return clean
    }

    fun isPinnedInConversations(context: Context): Boolean = prefs(context).getBoolean("pinned_in_conversations", true)

    fun setPinnedInConversations(context: Context, pinned: Boolean) {
        prefs(context).edit().putBoolean("pinned_in_conversations", pinned).apply()
    }
}
