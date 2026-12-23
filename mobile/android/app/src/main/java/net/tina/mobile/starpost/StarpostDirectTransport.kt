package net.tina.mobile.starpost

import net.tina.mobile.ServiceTransport
import org.json.JSONObject
import java.io.IOException

/** Direct adapter for Starpost's existing human mobile RPC, not an implementation of Hub. */
class StarpostDirectTransport internal constructor(
    private val send: (String, String, JSONObject, String?) -> JSONObject
) : ServiceTransport.Driver {
    constructor() : this(::mobileRequest)

    override fun supports(method: String?, path: String?): Boolean = method == "POST" && path == "/mobile/rpc"

    override fun request(serviceSession: JSONObject, method: String, path: String,
                         body: JSONObject?, context: JSONObject?, operationId: String?): JSONObject {
        require(supports(method, path)) { "不支持的星邮接口" }
        val stored = SessionStore.toNative(serviceSession)
        val base = stored.getString("server")
        val token = stored.getString("token")
        require(validServer(base)) { "星邮服务器地址须为 HTTPS" }
        if (stored.optLong("expiresAt", 0) <= System.currentTimeMillis()) throw IOException("星邮登录已过期")
        val input = requireNotNull(body) { "缺少星邮请求" }
        val action = input.optString("action", "")
        require(action.matches(Regex("[A-Za-z0-9._-]{1,128}"))) { "无效星邮动作" }
        val args = if (input.has("args")) requireNotNull(input.optJSONObject("args")) { "无效星邮参数" } else JSONObject()
        // Build a new envelope: caller context and other service credentials are never forwarded.
        return send(base, "/mobile/rpc", obj("action" to action, "args" to JSONObject(args.toString())), token)
    }

    companion object {
        @JvmStatic fun install() { ServiceTransport.installIfAbsent("starpost", StarpostDirectTransport()) }
    }
}
