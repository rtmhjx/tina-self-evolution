package net.tina.mobile.starpost

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.launch

/** Hosts the original Starpost Compose application inside the CooDock package. */
class StarpostActivity : ComponentActivity() {
    private lateinit var client: StarpostClient

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        client = ViewModelProvider(this)[StarpostClient::class.java]
        client.ownerNavigator = { server, human, bot, current ->
            net.tina.mobile.OwnerConversationBridge.open(this, server, human, bot) { current() }
        }
        lifecycleScope.launch { observeStarpostAlerts(this@StarpostActivity, client, ::openNoticeIfReady) }
        enableEdgeToEdge()
        setContent {
            val state by client.state.collectAsState()
            StarpostTheme(state.theme, state.dynamicColor) { StarpostApp(client, state) }
        }
    }

    private fun openNoticeIfReady(state: ClientState) {
        val action = intent?.action
        if (action !in listOf(OwnerAlerts.OPEN, OwnerAlerts.OPEN_CHAT) || state.starting || state.working || state.account.str("humanId").isEmpty()) return
        val path = intent.data?.pathSegments
        setIntent(Intent(this, StarpostActivity::class.java))
        if (action == OwnerAlerts.OPEN && path?.size == 2) client.openOwnerAlert(path[0], path[1])
        if (action == OwnerAlerts.OPEN_CHAT && path?.size == 3) client.openChatAlert(path[0], path[1], path[2])
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openNoticeIfReady(client.state.value)
    }

    override fun onResume() { super.onResume(); client.reloadHostSession() }
    override fun onStart() { super.onStart(); client.foreground(true) }
    override fun onStop() { client.foreground(false); super.onStop() }
    override fun onDestroy() { client.ownerNavigator = null; super.onDestroy() }
}

internal suspend fun observeStarpostAlerts(
    activity: ComponentActivity,
    client: StarpostClient,
    onState: (ClientState) -> Unit = {},
) {
    activity.repeatOnLifecycle(Lifecycle.State.RESUMED) {
        val alerts = OwnerAlerts(activity)
        if (alerts.subscription != null) runCatching { alerts.resume() }
        OwnerAlerts.refreshVisible = client::refresh
        try {
            client.state.collect { state ->
                val route = state.route
                val bot = state.account.str("botId")
                OwnerAlerts.visibleBot = bot.takeIf { state.signedIn && route.page == "owner" && route.before == null }
                if (OwnerAlerts.visibleBot != null) {
                    val messages = state.data.rows("messages").filter { it.str("botId") == bot }
                    alerts.seen(bot, messages.maxOfOrNull { it.optLong("cursor") } ?: 0)
                }
                onState(state)
            }
        } finally {
            OwnerAlerts.visibleBot = null
            OwnerAlerts.refreshVisible = null
        }
    }
}
