package net.tina.mobile

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Aliyun CooDock Cloud Channel (`https://8.137.59.209`) client + Starpost pairing helper.
 *
 * Flow:
 * 1. Authenticate human identity via FFA Hub Host Login (`acquireHostService("coodock")`)
 *    or one-time FFA Hub proof exchange (`POST /relay/ffa/login`).
 * 2. Pair a Bot via `starpost://pair?botId=...&ticket=...&coodock=1` (calls Starpost
 *    `worldAddons.pair`) or pick an already-owned Bot from Starpost `account.info` / direct Bot ID.
 * 3. Query `POST /dock/v1/channel/session` -> receives `ready` status and signed `lanDirect`
 *    descriptor automatically pushed by the desktop World.
 * 4. Every `/v1/...` request prefers automatic pinned-TLS LAN (`CooDockLanDirect`) when reachable on
 *    the same Wi-Fi, and seamlessly routes through Aliyun `/dock/v1/channel/{submit,result}` when
 *    off-LAN or behind a strict firewall.
 */
object CooDockCloudClient {
    const val CLOUD_ORIGIN = Settings.PUBLIC_RELAY_ORIGIN
    const val CLOUD_SCOPE = "$CLOUD_ORIGIN/_coodock_cloud/"
    const val CLOUD_SERVICE_SLOT = "coodock-cloud"
    private val BOT_ID_RE = Regex("^\\d{5,12}$")
    private val PAIR_TICKET_RE = Regex("^[A-Za-z0-9._~-]{12,512}$")
    private const val SESSION_REFRESH_MS = 45_000L
    private const val SESSION_OFFLINE_REFRESH_MS = 15_000L
    private const val SESSION_LAN_REFRESH_MS = 90_000L
    private const val POLL_DEADLINE_MS = 25_000L
    private const val MAX_CLOUD_RESPONSE = 17 * 1024 * 1024

    fun interface HttpTransport {
        fun post(url: String, headers: Map<String, String>, body: JSONObject): HttpReply
    }

    data class HttpReply(val status: Int, val body: String)

    data class PairLink(
        val botId: String,
        val ticket: String,
        val coodock: Boolean,
        val lanHint: JSONObject?,
        val botName: String,
    )

    data class StarpostBot(val botId: String, val name: String)

    data class CloudSession(
        val botId: String,
        val ready: Boolean,
        val state: String,
        val channel: String,
        val installationId: String,
        val routeEpoch: Long,
        val leaseId: String,
        val hostName: String,
        val lanDirect: CooDockLanDirect.LanDescriptor?,
        val fetchedAt: Long,
    )

    data class CloudAuthStatus(
        val ready: Boolean,
        val source: String,
        val subject: String,
        val displayName: String,
        val hasHostIdentity: Boolean,
        val hasStarpostSession: Boolean,
    )

    class CloudAuthRequired(message: String) : IOException(message)
    class CloudOfflineException(message: String) : IOException(message)

    private val sessionCache = ConcurrentHashMap<String, CloudSession>()
    private val tokenLock = Any()

    @Volatile
    internal var transport: HttpTransport = HttpTransport(::defaultPost)

    @JvmStatic
    fun isCloudEndpoint(endpoint: String?): Boolean =
        endpoint != null && endpoint.startsWith(CLOUD_SCOPE) && BOT_ID_RE.matches(endpoint.removePrefix(CLOUD_SCOPE))

    @JvmStatic
    fun endpointForBot(botId: String): String {
        val clean = normalizeBotId(botId) ?: throw IllegalArgumentException("请输入有效的 5-12 位数字 Bot ID")
        return CLOUD_SCOPE + clean
    }

    @JvmStatic
    fun botIdFromEndpoint(endpoint: String?): String =
        if (isCloudEndpoint(endpoint)) endpoint!!.removePrefix(CLOUD_SCOPE) else ""

    @JvmStatic
    fun normalizeBotId(raw: String?): String? {
        val clean = raw?.trim().orEmpty()
        return clean.takeIf { BOT_ID_RE.matches(it) }
    }

    @JvmStatic
    fun parsePairInput(raw: String?): PairLink? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        val path = uri.path.orEmpty()
        val validScheme = (scheme == "starpost" && host == "pair") ||
            (scheme == "https" && host in setOf("starpost.com.cn", "8.148.13.225") && path.trimEnd('/') == "/pair")
        if (!validScheme) return null
        val params = parseQuery(uri.rawQuery.orEmpty())
        val botId = normalizeBotId(params["botId"]) ?: return null
        val ticket = params["ticket"]?.trim().orEmpty()
        if (!PAIR_TICKET_RE.matches(ticket)) return null
        val coodock = params["coodock"] == "1" || params["coodock"] == "true"
        val lanHint = params["lanHint"]?.let { runCatching { JSONObject(it) }.getOrNull() }
        val botName = params["botName"]?.trim().orEmpty().take(64)
        return PairLink(botId, ticket, coodock, lanHint, botName)
    }

    internal fun parseQuery(rawQuery: String): Map<String, String> {
        if (rawQuery.isEmpty()) return emptyMap()
        val out = linkedMapOf<String, String>()
        for (part in rawQuery.split('&')) {
            if (part.isEmpty()) continue
            val idx = part.indexOf('=')
            val key = decodeQuery(if (idx >= 0) part.substring(0, idx) else part)
            val value = if (idx >= 0) decodeQuery(part.substring(idx + 1)) else ""
            if (key.isNotEmpty()) out[key] = value
        }
        return out
    }

    private fun decodeQuery(value: String): String =
        java.net.URLDecoder.decode(value, StandardCharsets.UTF_8.name())

    @JvmStatic
    fun proofAuthorizationUrl(context: Context): String {
        val deviceId = Settings(context).deviceId()
        val install = "coodock-phone-${deviceId.take(24)}"
        val dev = "dock-${deviceId.take(24)}"
        val query = "grant=coodock&scope=login&installationId=${urlEncode(install)}&deviceId=${urlEncode(dev)}"
        return "${FfaHubClient.transportUrl(FfaHubClient.DEFAULT_HUB_URL)}/?$query"
    }

    @JvmStatic
    fun authStatus(context: Context): CloudAuthStatus {
        val sessions = EcosystemSessions(context)
        val now = System.currentTimeMillis()
        val host = sessions.hostIdentity()
        val starpost = sessions.session("starpost")?.takeIf { it.optLong("expiresAt", Long.MAX_VALUE) > now }
        val cloud = sessions.session(CLOUD_SERVICE_SLOT)?.takeIf { it.optLong("expiresAt", 0L) > now + 15_000L }
        val source = cloud?.optString("source").orEmpty()
        val subject = cloud?.optString("subject").orEmpty().ifBlank { host?.optString("subject").orEmpty() }
            .ifBlank { starpost?.optString("hubSubject", starpost.optString("subject")).orEmpty() }
        val displayName = host?.optString("displayName").orEmpty().ifBlank { starpost?.optString("displayName").orEmpty() }
        return CloudAuthStatus(
            ready = cloud != null || host != null,
            source = source.ifBlank { if (host != null) "host_login" else "" },
            subject = subject,
            displayName = displayName,
            hasHostIdentity = host != null,
            hasStarpostSession = starpost != null,
        )
    }

    @JvmStatic
    @Throws(Exception::class)
    fun loginWithProof(context: Context, proof: String): JSONObject {
        val clean = proof.trim()
        require(clean.isNotEmpty() && clean.length <= 8192) { "请粘贴有效的一次性授权证明" }
        val deviceId = Settings(context).deviceId()
        val installationId = "coodock-phone-${deviceId.take(24)}"
        val dockDeviceId = "dock-${deviceId.take(24)}"
        val reply = exchangeProof(CLOUD_ORIGIN, clean, installationId, dockDeviceId)
        val stored = JSONObject()
            .put("serviceId", CLOUD_SERVICE_SLOT)
            .put("issuer", FfaHubClient.EXPECTED_ISSUER)
            .put("source", "ffa_local")
            .put("origin", CLOUD_ORIGIN)
            .put("subject", reply.optString("subject"))
            .put("expiresAt", reply.getLong("expiresAt"))
            .put("credential", JSONObject().put("accessToken", reply.getJSONObject("credential").getString("accessToken")))
        EcosystemSessions(context).putSession(CLOUD_SERVICE_SLOT, stored)
        sessionCache.clear()
        return stored
    }

    internal fun exchangeProof(origin: String, proof: String, installationId: String, deviceId: String): JSONObject {
        val body = JSONObject()
            .put("proof", proof)
            .put("installation_id", installationId)
            .put("device_id", deviceId)
        val reply = transport.post(
            origin.trimEnd('/') + "/relay/ffa/login",
            mapOf("Content-Type" to "application/json", "Accept" to "application/json"),
            body,
        )
        if (reply.status !in 200..299) {
            throw IOException(extractError(reply.body) ?: "授权未完成，请核对 FFA Hub 账号并重新申请证明（HTTP ${reply.status}）")
        }
        val payload = unwrapResult(JSONObject(reply.body))
        val token = payload.optJSONObject("credential")?.optString("accessToken").orEmpty()
        val expiresAt = payload.optLong("expiresAt", 0L)
        if (payload.optString("principalType") != "human" || token.isEmpty() || expiresAt <= System.currentTimeMillis()) {
            throw IOException("未收到有效的 CooDock 阿里云通道凭据")
        }
        return payload
    }

    @JvmStatic
    @Throws(Exception::class)
    fun ensureCloudToken(context: Context, forceRefresh: Boolean = false): String {
        synchronized(tokenLock) {
            val sessions = EcosystemSessions(context)
            val now = System.currentTimeMillis()
            if (!forceRefresh) {
                val cached = sessions.session(CLOUD_SERVICE_SLOT)
                val token = cached?.optJSONObject("credential")?.optString("accessToken").orEmpty()
                if (token.isNotEmpty() && cached != null && cached.optLong("expiresAt", 0L) > now + 30_000L) {
                    return token
                }
            }
            val host = sessions.hostIdentity()
            if (host != null) {
                val hubBase = host.optString("hubBase", FfaHubClient.DEFAULT_HUB_URL)
                val secret = host.optString("bearerSecret")
                if (secret.isNotEmpty()) {
                    when (val acq = FfaHubClient().acquireHostService(hubBase, secret, "coodock")) {
                        is FfaHubClient.Acquisition.Ready -> {
                            val session = acq.session
                            val token = session.optString("accessToken")
                            val expiresAt = session.optLong("expiresAt", 0L)
                            if (session.optString("audience") == "coodock" && token.isNotEmpty() && expiresAt > now) {
                                val stored = JSONObject()
                                    .put("serviceId", CLOUD_SERVICE_SLOT)
                                    .put("issuer", FfaHubClient.EXPECTED_ISSUER)
                                    .put("source", "host_login")
                                    .put("origin", CLOUD_ORIGIN)
                                    .put("subject", session.optString("subject", host.optString("subject")))
                                    .put("expiresAt", expiresAt)
                                    .put("credential", JSONObject().put("accessToken", token))
                                sessions.putSession(CLOUD_SERVICE_SLOT, stored)
                                return token
                            }
                        }
                        is FfaHubClient.Acquisition.AuthorizationRequired ->
                            throw CloudAuthRequired("请在 FFA Hub 确认 CooDock 服务授权，或在下方获取一次性证明")
                        is FfaHubClient.Acquisition.Pending ->
                            throw CloudAuthRequired("FFA Hub 宿主授权尚在等待批准")
                        is FfaHubClient.Acquisition.BusinessAccountRequired ->
                            throw CloudAuthRequired("请先在 FFA Hub 确认 CooDock 业务账号或获取一次性证明")
                    }
                }
            }
            throw CloudAuthRequired("请先登录 FFA Hub 账号（配对宿主或粘贴一次性证明）以开通阿里云通道")
        }
    }

    @JvmStatic
    fun clearCloudToken(context: Context) {
        synchronized(tokenLock) {
            runCatching { EcosystemSessions(context).clearSession(CLOUD_SERVICE_SLOT) }
            sessionCache.clear()
        }
    }

    @JvmStatic
    @Throws(Exception::class)
    fun redeemStarpostPair(context: Context, link: PairLink): JSONObject {
        val starpost = readStarpostCredential(context)
            ?: throw CloudAuthRequired("扫码绑定新 Bot 需要先登录星邮 / FFA Hub 账号")
        return starpostRpc(
            starpost.first,
            starpost.second,
            "worldAddons.pair",
            JSONObject().put("botId", link.botId).put("ticket", link.ticket),
        )
    }

    @JvmStatic
    fun listStarpostBots(context: Context): List<StarpostBot> {
        val starpost = readStarpostCredential(context) ?: return emptyList()
        return runCatching {
            val info = starpostRpc(starpost.first, starpost.second, "account.info", JSONObject())
            val bots = info.optJSONArray("bots") ?: JSONArray()
            buildList {
                for (i in 0 until bots.length()) {
                    val row = bots.optJSONObject(i) ?: continue
                    val id = normalizeBotId(row.optString("botId")) ?: continue
                    val name = row.optString("name").ifBlank { row.optString("nickname") }.ifBlank { "Bot $id" }
                    add(StarpostBot(id, name))
                }
            }
        }.getOrDefault(emptyList())
    }

    private fun readStarpostCredential(context: Context): Pair<String, String>? {
        val stored = EcosystemSessions(context).session("starpost") ?: return null
        if (stored.optLong("expiresAt", Long.MAX_VALUE) <= System.currentTimeMillis()) return null
        val cred = stored.optJSONObject("credential") ?: stored.optJSONObject("credentials") ?: return null
        val token = cred.optString("accessToken", cred.optString("token"))
        if (token.isEmpty()) return null
        val base = cred.optString("baseUrl", stored.optString("baseUrl", FfaHubClient.DEFAULT_STARPOST_URL))
            .ifBlank { FfaHubClient.DEFAULT_STARPOST_URL }
        return base.trimEnd('/') to token
    }

    internal fun starpostRpc(baseUrl: String, token: String, action: String, args: JSONObject): JSONObject {
        val payload = JSONObject().put("action", action).put("args", args)
        val headers = mapOf(
            "Content-Type" to "application/json",
            "Accept" to "application/json",
            "Authorization" to "Bearer $token",
        )
        val reply = try {
            transport.post("$baseUrl/mobile/rpc", headers, payload)
        } catch (firstError: IOException) {
            if (baseUrl != FfaHubClient.DEFAULT_STARPOST_URL) throw firstError
            transport.post("https://8.148.13.225/mobile/rpc", headers, payload)
        }
        val json = runCatching { JSONObject(reply.body) }.getOrElse {
            throw IOException("星邮服务响应异常（HTTP ${reply.status}）")
        }
        if (reply.status != 200 || !json.optBoolean("ok")) {
            throw IOException(json.optString("message").ifBlank { json.optString("error") }.ifBlank { "星邮请求失败（${reply.status}）" })
        }
        return json.optJSONObject("result") ?: JSONObject()
    }

    @JvmStatic
    @Throws(Exception::class)
    fun refreshSession(
        context: Context,
        botId: String,
        force: Boolean = false,
        syncLanProbe: Boolean = false,
    ): CloudSession {
        val now = System.currentTimeMillis()
        val cached = sessionCache[botId]
        if (!force && cached != null) {
            val lan = cached.lanDirect
            val lanValid = lan != null && CooDockLanDirect.isActive(botId) && lan.expiresAt > now + 20_000L
            val ttl = if (!cached.ready) SESSION_OFFLINE_REFRESH_MS else if (lanValid) SESSION_LAN_REFRESH_MS else SESSION_REFRESH_MS
            if (now - cached.fetchedAt < ttl) {
                return cached
            }
        }
        val token = ensureCloudToken(context)
        val session = fetchSession(CLOUD_ORIGIN, token, botId, now)
        sessionCache[botId] = session
        if (session.ready && session.lanDirect != null && syncLanProbe) {
            CooDockLanDirect.probeAndSelect(botId, session.lanDirect)
        }
        val activeBotId = botIdFromEndpoint(Settings(context).managementSettings().remoteEndpoint())
        if (activeBotId == botId) {
            Settings.setLanReachable(CooDockLanDirect.isActive(botId))
        }
        return session
    }

    internal fun fetchSession(origin: String, token: String, botId: String, now: Long = System.currentTimeMillis()): CloudSession {
        val reply = cloudPost(origin, "/dock/v1/channel/session", token, JSONObject().put("botId", botId))
        if (reply.status == 401 || reply.status == 403) {
            throw CloudAuthRequired(extractError(reply.body) ?: "阿里云通道授权无效或已过期，请重新登录 FFA Hub")
        }
        if (reply.status !in 200..299) {
            throw IOException(extractError(reply.body) ?: "阿里云通道查询失败（HTTP ${reply.status}）")
        }
        val payload = unwrapResult(JSONObject(reply.body))
        val ready = payload.optBoolean("ready", false)
        val rawLan = if (ready) payload.optJSONObject("lanDirect") else null
        val lan = if (ready && rawLan != null) CooDockLanDirect.configure(botId, rawLan, probeAsync = true) else {
            if (!ready) CooDockLanDirect.clear(botId)
            null
        }
        return CloudSession(
            botId = payload.optString("botId", botId),
            ready = ready,
            state = payload.optString("state", if (ready) "online" else "runtime_offline"),
            channel = payload.optString("channel", "aliyun-coodock"),
            installationId = payload.optString("installationId"),
            routeEpoch = payload.optLong("routeEpoch", 0L),
            leaseId = payload.optString("leaseId"),
            hostName = lan?.hostName ?: payload.optString("hostName"),
            lanDirect = lan,
            fetchedAt = now,
        )
    }

    @JvmStatic
    fun cachedSession(botId: String): CloudSession? = sessionCache[botId]

    @JvmStatic
    fun clearSessionCache(botId: String? = null) {
        if (botId == null) sessionCache.clear() else sessionCache.remove(botId)
    }

    /**
     * Unified JSON request entry point for all CooDock features (`SyncClient`, `WorldHostClient`,
     * `CooTabTarget`, `ModelPanel`, `EcosystemSessions`, `MainActivity`).
     *
     * Automatically uses verified pinned-TLS LAN direct when reachable and falls back transparently
     * to Aliyun `/dock/v1/channel/{submit,result}` when off-LAN or blocked by firewall.
     */
    @JvmStatic
    @Throws(Exception::class)
    fun requestJson(
        context: Context,
        connection: Settings.Connection,
        method: String,
        path: String,
        body: JSONObject? = null,
    ): JSONObject {
        val botId = botIdFromEndpoint(connection.endpoint)
        if (botId.isEmpty()) throw IllegalArgumentException("无效的云端 Bot 连接地址")
        val normalizedBody = sanitizeBody(method, path, body)
        val session = try {
            refreshSession(context, botId)
        } catch (auth: CloudAuthRequired) {
            clearCloudToken(context)
            throw auth
        }
        if (!session.ready) {
            throw CloudOfflineException("电脑端 Bot $botId 尚未接入阿里云通道（${session.state}）")
        }

        // Fast path: verified server-signed LAN direct (zero manual IP setup).
        val lanTarget = CooDockLanDirect.activeTarget(botId)
        if (lanTarget != null) {
            try {
                val lanReply = CooDockLanDirect.execute(lanTarget, method, path, normalizedBody)
                Settings.setLanReachable(true)
                if (lanReply.status !in 200..299) {
                    throw SyncHttpFailure(lanReply.status, extractError(lanReply.body).orEmpty())
                }
                return if (lanReply.body.isBlank()) JSONObject() else JSONObject(lanReply.body)
            } catch (httpFailure: SyncHttpFailure) {
                throw httpFailure
            } catch (_: IOException) {
                // LAN became unreachable; invalidate and fall through cleanly to Aliyun cloud relay.
                CooDockLanDirect.invalidate(botId, lanTarget.descriptor)
                Settings.setLanReachable(false)
            }
        }

        // Cloud path: Aliyun `/dock/v1/channel/submit` + `/dock/v1/channel/result`.
        val token = ensureCloudToken(context)
        return executeCloudRpc(CLOUD_ORIGIN, token, botId, method, path, normalizedBody)
    }

    internal fun sanitizeBody(method: String, path: String, body: JSONObject?): JSONObject? {
        if (body == null) return null
        if ("POST" == method && path == "/v1/pet/touch") {
            return JSONObject().put("id", body.optString("id")).put("kind", body.optString("kind"))
        }
        return body
    }

    internal fun executeCloudRpc(
        origin: String,
        token: String,
        botId: String,
        method: String,
        path: String,
        body: JSONObject?,
    ): JSONObject {
        val requestId = UUID.randomUUID().toString()
        val submitPayload = JSONObject()
            .put("botId", botId)
            .put("requestId", requestId)
            .put("method", method)
            .put("path", path)
        if (body != null) submitPayload.put("body", body)

        val submitReply = cloudPost(origin, "/dock/v1/channel/submit", token, submitPayload)
        if (submitReply.status == 401 || submitReply.status == 403) {
            throw CloudAuthRequired(extractError(submitReply.body) ?: "阿里云通道授权已过期")
        }
        if (submitReply.status !in 200..299) {
            throw IOException(extractError(submitReply.body) ?: "阿里云中转提交失败（HTTP ${submitReply.status}）")
        }
        var receipt = unwrapResult(JSONObject(submitReply.body))
        val deadline = System.currentTimeMillis() + POLL_DEADLINE_MS
        while (receipt.optString("state") == "pending") {
            if (System.currentTimeMillis() >= deadline) {
                throw IOException("阿里云中转等待电脑端响应超时")
            }
            Thread.sleep(250L)
            val pollReply = cloudPost(
                origin,
                "/dock/v1/channel/result",
                token,
                JSONObject().put("botId", botId).put("requestId", requestId),
            )
            if (pollReply.status == 401 || pollReply.status == 403) {
                throw CloudAuthRequired(extractError(pollReply.body) ?: "阿里云通道授权已过期")
            }
            if (pollReply.status !in 200..299) {
                throw IOException(extractError(pollReply.body) ?: "阿里云中转回执查询失败（HTTP ${pollReply.status}）")
            }
            receipt = unwrapResult(JSONObject(pollReply.body))
        }
        val state = receipt.optString("state")
        if (state != "completed") {
            val detail = receipt.optString("error").ifBlank { state.ifBlank { "unknown" } }
            throw CloudOfflineException("云端请求未完成（$detail）")
        }
        val status = receipt.optInt("status", 502)
        val resultBody = receipt.opt("body")
        val bodyJson = when (resultBody) {
            is JSONObject -> resultBody
            is String -> runCatching { JSONObject(resultBody) }.getOrDefault(JSONObject())
            else -> JSONObject()
        }
        if (status !in 200..299) {
            throw SyncHttpFailure(status, bodyJson.optString("error", ""))
        }
        return bodyJson
    }

    private fun cloudPost(origin: String, path: String, token: String, body: JSONObject): HttpReply =
        transport.post(
            origin.trimEnd('/') + path,
            mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to "application/json",
                "Authorization" to "Bearer $token",
            ),
            body,
        )

    private fun unwrapResult(json: JSONObject): JSONObject =
        if (json.has("result") && json.optJSONObject("result") != null) json.getJSONObject("result") else json

    private fun extractError(raw: String): String? = runCatching {
        val json = JSONObject(raw)
        json.optString("message").ifBlank { json.optString("error") }.takeIf { it.isNotBlank() }
    }.getOrNull()

    private fun urlEncode(value: String): String =
        java.net.URLEncoder.encode(value, StandardCharsets.UTF_8.name())

    private fun defaultPost(url: String, headers: Map<String, String>, body: JSONObject): HttpReply {
        val resolved = FfaHubClient.transportUrl(url)
        val conn = URI(resolved).toURL().openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 8_000
            conn.readTimeout = 20_000
            headers.forEach(conn::setRequestProperty)
            val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
            conn.doOutput = true
            conn.setFixedLengthStreamingMode(bytes.size)
            conn.outputStream.use { it.write(bytes) }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = readBounded(stream, if (status in 200..299) MAX_CLOUD_RESPONSE else 16_384)
            return HttpReply(status, text)
        } finally {
            conn.disconnect()
        }
    }

    private fun readBounded(stream: InputStream?, limit: Int): String {
        if (stream == null) return ""
        stream.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (out.size() + n > limit) throw IOException("Cloud response exceeds limit")
                out.write(buf, 0, n)
            }
            return out.toString(StandardCharsets.UTF_8.name())
        }
    }
}
