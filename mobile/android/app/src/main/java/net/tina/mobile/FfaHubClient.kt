package net.tina.mobile

import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.net.ssl.HttpsURLConnection

class FfaHubClient(private val transport: Transport = Transport(::httpsPost)) {
    fun interface Transport {
        fun post(url: String, headers: Map<String, String>, body: JSONObject): JSONObject
    }

    companion object {
        const val EXPECTED_ISSUER = "https://ffahub.net"
        const val DEFAULT_HUB_URL = EXPECTED_ISSUER
        const val DEFAULT_STARPOST_URL = "https://starpost.com.cn"
        private val random = SecureRandom()
        private val encoder = Base64.getUrlEncoder().withoutPadding()
        private fun randomSecret() = encoder.encodeToString(ByteArray(32).also(random::nextBytes))
        private fun digest(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        fun generatePkceVerifier() = randomSecret()
        fun pkceChallenge(verifier: String): String = encoder.encodeToString(digest(verifier))
        fun generateHostSecret() = randomSecret()
        fun sha256Hex(value: String) = digest(value).joinToString("") { "%02x".format(it) }

        internal fun httpsUrl(value: String): URI = URI(value).also {
            require(it.scheme == "https" && it.host != null && it.userInfo == null &&
                (it.port == -1 || it.port in 1..65535)) { "请输入有效的 HTTPS 地址" }
        }
        internal fun baseUrl(value: String): String = httpsUrl(value.trim()).also {
            require(it.rawPath in listOf("", "/") && it.rawQuery == null && it.rawFragment == null) { "请输入 HTTPS 服务根地址" }
        }.toString().trimEnd('/')

        internal fun transportUrl(value: String): String {
            val uri = httpsUrl(value)
            if (uri.host.equals("ffahub.net", ignoreCase = true) && (uri.port == -1 || uri.port == 443)) {
                val raw = uri.toString()
                val idx = raw.indexOf("://")
                val slash = raw.indexOf('/', idx + 3)
                val query = raw.indexOf('?', idx + 3)
                val frag = raw.indexOf('#', idx + 3)
                val cut = listOf(slash, query, frag).filter { it >= 0 }.minOrNull()
                val suffix = if (cut != null) raw.substring(cut) else ""
                return "https://8.148.13.225:8443$suffix"
            }
            return uri.toString()
        }

        private fun httpsPost(url: String, headers: Map<String, String>, body: JSONObject): JSONObject {
            val resolved = transportUrl(url)
            val connection = URI(resolved).toURL().openConnection() as HttpsURLConnection
            try {
                connection.requestMethod = "POST"
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 10000
                connection.readTimeout = 15000
                connection.doOutput = true
                headers.forEach(connection::setRequestProperty)
                val bytes = body.toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
                val status = connection.responseCode
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                val raw = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                if (status !in 200..299) {
                    val message = runCatching {
                        val json = JSONObject(raw)
                        json.optString("message").ifBlank { json.optString("error") }
                    }.getOrNull()
                    throw IOException(message?.takeIf { it.isNotBlank() } ?: "登录服务请求失败（$status）")
                }
                return JSONObject(raw)
            } finally { connection.disconnect() }
        }
    }

    data class Account(val id: String, val nickname: String)
    data class Flow(val flowId: String, val expiresAt: Long, val status: String)
    sealed interface Authentication
    data class HubChoice(val accounts: List<Account>) : Authentication
    data class Consent(val account: Account) : Authentication
    data class Authorization(val authorizationCode: String, val expiresAt: Long)
    sealed interface Redemption
    class SignedIn(val token: String, val account: Account, val botId: String, val expiresAt: Long,
                   val hubSubject: String, val marketProof: Any?) : Redemption
    data class BusinessChoice(val choiceId: String, val accounts: List<Account>) : Redemption
    data class Pairing(val hostLoginId: String, val shortCode: String, val authorizationUrl: String, val expiresAt: Long)
    sealed interface Identity {
        object Pending : Identity
        data class Ready(val issuer: String, val subject: String, val displayName: String, val hostLoginId: String, val expiresAt: Long) : Identity
    }
    sealed interface Acquisition {
        object Pending : Acquisition
        class Ready(val session: JSONObject) : Acquisition {
            fun starpostSession(host: JSONObject, serviceBase: String = DEFAULT_STARPOST_URL): JSONObject {
                require(session.getString("issuer") == EXPECTED_ISSUER && session.getString("audience") == "starpost")
                val subject = session.getString("subject")
                require(subject == host.getString("subject")) { "星邮会话与宿主主体不符" }
                val business = session.opt("businessId") as? String
                require(!business.isNullOrBlank()) { "星邮会话缺少业务号" }
                val account = Account(business, host.optString("displayName"))
                val result = SignedIn(session.getString("accessToken"), account, session.opt("botId") as? String ?: "",
                    session.getLong("expiresAt"), subject, session.opt("marketProof").takeUnless { it == JSONObject.NULL })
                val base = (session.opt("baseUrl") as? String)?.takeIf { it.isNotBlank() } ?: serviceBase
                return FfaHubAuthDriver.starpostSession(result, base)
            }
        }
        object AuthorizationRequired : Acquisition
        data class BusinessAccountRequired(val accounts: List<String>) : Acquisition
    }
    data class BrowserFlow(val requestId: String, val authorizationUrl: String, val expiresAt: Long, internal val idField: String)

    private fun post(base: String, path: String, vararg fields: Pair<String, Any?>, bearer: String? = null): JSONObject {
        val headers = mutableMapOf("Content-Type" to "application/json")
        if (bearer != null) headers["Authorization"] = "Bearer $bearer"
        val body = JSONObject().apply { fields.forEach { (key, value) -> if (value != null) put(key, value) } }
        val response = transport.post(baseUrl(base) + path, headers, body)
        check(response.getBoolean("ok")) {
            response.optString("message").ifBlank { response.optString("error") }.ifBlank { "登录服务请求失败" }
        }
        return response.getJSONObject("result").also(::checkIssuer)
    }

    private fun checkIssuer(json: JSONObject) {
        for (key in listOf("issuer", "hubIssuer")) if (json.has(key)) {
            require(json.getString(key) == EXPECTED_ISSUER) { "FFA Hub 签发者不匹配" }
        }
    }
    private fun JSONObject.required(key: String) = (opt(key) as? String)?.takeIf { it.isNotBlank() }
        ?: throw IllegalArgumentException("登录响应缺少 $key")
    private fun account(json: JSONObject) = Account(json.required("id"), json.optString("nickname"))
    private fun accounts(json: JSONObject) = json.getJSONArray("accounts").let { list ->
        List(list.length()) { account(list.getJSONObject(it)) }
    }
    private fun mobile(base: String, action: String, flow: String, verifier: String, vararg fields: Pair<String, Any?>) =
        post(base, "/v1/starpost-mobile/$action", "flowId" to flow, "verifier" to verifier, *fields)

    fun startStarpostMobile(hubBase: String, intent: String, challenge: String): Flow {
        val r = post(hubBase, "/v1/starpost-mobile/start", "intent" to intent, "challenge" to challenge)
        check(r.getString("status") == "credentials")
        return Flow(r.required("flowId"), r.getLong("expiresAt"), "credentials")
    }
    fun sendStarpostCode(hubBase: String, flowId: String, verifier: String, email: String): JSONObject =
        mobile(hubBase, "code", flowId, verifier, "email" to email).also { it.required("challengeId") }
    fun authenticateStarpost(hubBase: String, flowId: String, verifier: String, email: String, method: String,
                             password: String? = null, code: String? = null, nickname: String? = null): Authentication {
        val r = mobile(hubBase, "authenticate", flowId, verifier, "email" to email, "method" to method,
            "password" to password, "code" to code, "nickname" to nickname)
        return when (r.getString("status")) {
            "hub_choice" -> HubChoice(accounts(r))
            "consent" -> Consent(account(r.getJSONObject("account")))
            else -> error("未知的 Hub 登录步骤")
        }
    }
    fun chooseStarpostHubAccount(hubBase: String, flowId: String, verifier: String, subject: String): Consent {
        val r = mobile(hubBase, "choose", flowId, verifier, "subject" to subject)
        check(r.getString("status") == "consent")
        return Consent(account(r.getJSONObject("account")))
    }
    fun authorizeStarpost(hubBase: String, flowId: String, verifier: String): Authorization {
        val r = mobile(hubBase, "authorize", flowId, verifier, "accepted" to true)
        return Authorization(r.required("authorizationCode"), r.getLong("expiresAt"))
    }
    private fun signedIn(r: JSONObject): SignedIn {
        check(r.getString("status") == "complete")
        require(r.has("hubIssuer") || r.has("issuer")) { "星邮未返回 Hub 签发者" }
        val profile = r.optJSONObject("account") ?: r
        val business = profile.optString("humanId").ifBlank { profile.required("id") }
        return SignedIn(r.optString("accessToken").ifBlank { r.required("token") }, Account(business, profile.optString("nickname")),
            profile.optString("botId"), r.getLong("expiresAt"), r.required("hubSubject"), r.opt("marketProof").takeUnless { it == JSONObject.NULL })
    }
    fun redeemStarpostNative(starpostBase: String, authorizationCode: String, verifier: String): Redemption {
        val r = post(starpostBase, "/mobile/hub/native/redeem", "authorizationCode" to authorizationCode, "verifier" to verifier)
        return if (r.getString("status") == "business_choice") BusinessChoice(r.required("choiceId"), accounts(r)) else signedIn(r)
    }
    fun chooseStarpostBusiness(starpostBase: String, choiceId: String, businessId: String, verifier: String) =
        signedIn(post(starpostBase, "/mobile/hub/native/business", "choiceId" to choiceId, "businessId" to businessId, "verifier" to verifier))

    fun beginHostLogin(hubBase: String, challengeHex: String, label: String): Pairing {
        val r = post(hubBase, "/v1/host-login/begin", "challenge" to challengeHex, "label" to label)
        val code = r.required("shortCode")
        require(code.matches(Regex("[A-Z0-9_-]{8}"))) { "宿主短码无效" }
        return Pairing(r.required("hostLoginId"), code, httpsUrl(r.required("authorizationUrl")).toString(), r.getLong("expiresAt"))
    }
    fun hostIdentity(hubBase: String, bearerSecret: String): Identity {
        val r = post(hubBase, "/v1/host-login/identity", bearer = bearerSecret)
        return when (r.getString("status")) {
            "pending" -> Identity.Pending
            "ready" -> Identity.Ready(r.required("issuer"), r.required("subject"), r.optString("displayName"), r.required("hostLoginId"), r.getLong("expiresAt"))
            else -> error("未知的宿主登录状态")
        }
    }
    fun acquireHostService(hubBase: String, bearerSecret: String, service: String, businessId: String? = null): Acquisition {
        val r = post(hubBase, "/v1/host-login/acquire", "service" to service, "businessId" to businessId, bearer = bearerSecret)
        return when (r.getString("status")) {
            "pending" -> Acquisition.Pending
            "ready" -> Acquisition.Ready(r.getJSONObject("session").also(::checkIssuer))
            "authorization_required" -> Acquisition.AuthorizationRequired
            "business_account_required" -> Acquisition.BusinessAccountRequired(r.getJSONArray("accounts").let { a -> List(a.length()) { a.getString(it) } })
            else -> error("未知的服务授权状态")
        }
    }
    fun logoutHostLogin(hubBase: String, bearerSecret: String) =
        post(hubBase, "/v1/host-login/logout", bearer = bearerSecret).getBoolean("revoked")

    fun startStarpostBrowserHub(starpostBase: String, challenge: String): BrowserFlow {
        val r = post(starpostBase, "/mobile/hub/start", "challenge" to challenge)
        val field = if (r.has("requestId")) "requestId" else "flowId"
        return BrowserFlow(r.required(field), httpsUrl(r.required("authorizationUrl")).toString(), r.getLong("expiresAt"), field)
    }
    fun pollStarpostBrowserHub(starpostBase: String, requestId: String, verifier: String, idField: String = "requestId"): SignedIn? {
        require(idField == "requestId" || idField == "flowId")
        val r = post(starpostBase, "/mobile/hub/poll", idField to requestId, "verifier" to verifier)
        return if (r.getString("status") == "pending") null else signedIn(r)
    }
}
