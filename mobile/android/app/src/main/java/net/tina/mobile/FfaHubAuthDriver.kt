package net.tina.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import net.tina.mobile.starpost.SessionStore
import org.json.JSONObject

object FfaHubAuthDriver {
    @JvmStatic
    @Synchronized
    fun install(context: Context) {
        if (EcosystemAuthentication.available()) return
        val app = context.applicationContext
        EcosystemAuthentication.install launch@{ ctx, services ->
            val mode = when {
                services == listOf("starpost") -> "login"
                services.any { it in setOf("starpost", "figure") } -> "pair"
                services.all { it == "flower-town" || it == "bottle" } -> "security"
                else -> return@launch false
            }
            val caller = ctx ?: app
            val intent = Intent(caller, EcosystemAccountActivity::class.java)
                .putExtra(EcosystemAccountActivity.EXTRA_MODE, mode)
                .putStringArrayListExtra(EcosystemAccountActivity.EXTRA_SERVICES, ArrayList(services))
            if (caller !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            caller.startActivity(intent)
            true
        }
    }

    internal fun starpostSession(result: FfaHubClient.SignedIn, base: String): JSONObject {
        require(result.expiresAt > System.currentTimeMillis()) { "星邮会话已过期" }
        val native = JSONObject()
            .put("issuer", FfaHubClient.EXPECTED_ISSUER).put("hubSubject", result.hubSubject)
            .put("humanId", result.account.id).put("botId", result.botId).put("displayName", result.account.nickname)
            .put("token", result.token).put("server", base).put("expiresAt", result.expiresAt)
            .put("marketProof", result.marketProof)
        return SessionStore.toHost(native, null)
    }
}
