package net.tina.mobile.starpost

import android.content.Context

/** The identity author can install a launcher without replacing Starpost's native UI.
 * A successful launcher writes its service-scoped session through EcosystemSessions;
 * StarpostActivity imports it on resume. Returning false leaves native login available.
 */
object StarpostHostAuthentication {
    fun interface Launcher { fun signIn(context: Context): Boolean }

    @Volatile private var launcher: Launcher? = null

    @JvmStatic fun install(value: Launcher?) { launcher = value }
    @JvmStatic fun available(): Boolean = launcher != null
    @JvmStatic fun request(context: Context): Boolean = launcher?.signIn(context) ?: false
}
