package net.tina.mobile

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONArray

internal data class HubLoginUiState(
    val step: Step = Step.Idle, val accounts: List<FfaHubClient.Account> = emptyList(),
    val account: FfaHubClient.Account? = null, val authorizationUrl: String = "", val busy: Boolean = false,
    val message: String = "", val completed: Boolean = false
) {
    enum class Step { Idle, Credentials, HubChoice, Consent, BusinessChoice, BrowserPending }
}

internal class FfaHubLoginModel(app: Application) : AndroidViewModel(app) {
    private val hub = FfaHubClient()
    private val hubState = MutableStateFlow(HubLoginUiState())
    val hubLogin = hubState.asStateFlow()
    private var hubJob: Job? = null
    private class HubAttempt(hub: String, service: String, val sessions: EcosystemSessions) {
        val hubBase = FfaHubClient.baseUrl(hub)
        val starpostBase = FfaHubClient.baseUrl(service)
        val ticket = sessions.beginLogin(listOf("starpost"))
        val verifier = FfaHubClient.generatePkceVerifier()
        var flowId = ""
        var choiceId = ""
        var authorizedCode = ""
        var browserFlow: FfaHubClient.BrowserFlow? = null
    }
    private var hubAttempt: HubAttempt? = null

    fun resetHubLogin() {
        hubJob?.cancel()
        hubAttempt?.let { it.sessions.cancelLogin(it.ticket) }
        hubAttempt = null
        hubState.value = HubLoginUiState()
    }

    private fun beginHub(hubUrl: String, serviceUrl: String, action: suspend HubAttempt.() -> Unit) {
        resetHubLogin()
        try {
            hubAttempt = HubAttempt(hubUrl, serviceUrl, EcosystemSessions(getApplication()))
            hubStep(HubLoginUiState.Step.Idle, action)
        } catch (e: Exception) { hubState.update { it.copy(message = e.message ?: "无法开始登录") } }
    }

    private fun hubStep(step: HubLoginUiState.Step, action: suspend HubAttempt.() -> Unit) {
        val attempt = hubAttempt ?: return
        if (hubState.value.busy || hubState.value.step != step) return
        hubState.update { it.copy(busy = true, message = "") }
        hubJob = viewModelScope.launch {
            try {
                attempt.action()
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { hubState.update { it.copy(message = e.message ?: "登录失败，请重试") } }
            finally { if (isActive) hubState.update { it.copy(busy = false) } }
        }
    }

    private fun startNativeHub(intent: String, hubUrl: String, serviceUrl: String, action: suspend HubAttempt.() -> Unit) {
        if (hubState.value.step == HubLoginUiState.Step.Credentials) {
            hubStep(HubLoginUiState.Step.Credentials, action)
            return
        }
        beginHub(hubUrl, serviceUrl) {
            val challenge = FfaHubClient.pkceChallenge(verifier)
            flowId = withContext(Dispatchers.IO) { hub.startStarpostMobile(hubBase, intent, challenge).flowId }
            hubState.update { it.copy(step = HubLoginUiState.Step.Credentials) }
            action()
        }
    }

    fun sendHubCode(intent: String, hubUrl: String, serviceUrl: String, email: String) = startNativeHub(intent, hubUrl, serviceUrl) {
        val receipt = withContext(Dispatchers.IO) { hub.sendStarpostCode(hubBase, flowId, verifier, email.trim()) }
        hubState.update { it.copy(message = receipt.optString("message", "验证码已发送")) }
    }

    fun submitHubCredentials(intent: String, hubUrl: String, serviceUrl: String, email: String, method: String, password: String?, code: String?, nickname: String?) =
        startNativeHub(intent, hubUrl, serviceUrl) {
            val result = withContext(Dispatchers.IO) {
                hub.authenticateStarpost(hubBase, flowId, verifier, email.trim(), method, password, code, nickname)
            }
            when (result) {
                is FfaHubClient.HubChoice -> hubState.update { it.copy(step = HubLoginUiState.Step.HubChoice, accounts = result.accounts) }
                is FfaHubClient.Consent -> showConsent(result)
            }
        }

    private fun showConsent(consent: FfaHubClient.Consent) = hubState.update {
        it.copy(step = HubLoginUiState.Step.Consent, account = consent.account, accounts = emptyList())
    }

    fun selectHubAccount(subject: String) = hubStep(HubLoginUiState.Step.HubChoice) {
        showConsent(withContext(Dispatchers.IO) { hub.chooseStarpostHubAccount(hubBase, flowId, verifier, subject) })
    }

    fun confirmHubAuthorize() = hubStep(HubLoginUiState.Step.Consent) {
        if (authorizedCode.isEmpty()) authorizedCode = withContext(Dispatchers.IO) {
            hub.authorizeStarpost(hubBase, flowId, verifier).authorizationCode
        }
        when (val result = withContext(Dispatchers.IO) { hub.redeemStarpostNative(starpostBase, authorizedCode, verifier) }) {
            is FfaHubClient.SignedIn -> finishHub(result)
            is FfaHubClient.BusinessChoice -> {
                choiceId = result.choiceId
                hubState.update { it.copy(step = HubLoginUiState.Step.BusinessChoice, accounts = result.accounts) }
            }
        }
    }

    fun selectBusinessAccount(businessId: String) = hubStep(HubLoginUiState.Step.BusinessChoice) {
        finishHub(withContext(Dispatchers.IO) { hub.chooseStarpostBusiness(starpostBase, choiceId, businessId, verifier) })
    }

    fun startBrowserHub(serviceUrl: String = FfaHubClient.DEFAULT_STARPOST_URL) =
        beginHub(FfaHubClient.DEFAULT_HUB_URL, serviceUrl) {
            val challenge = FfaHubClient.pkceChallenge(verifier)
            val flow = withContext(Dispatchers.IO) { hub.startStarpostBrowserHub(starpostBase, challenge) }
            browserFlow = flow
            hubState.value = HubLoginUiState(HubLoginUiState.Step.BrowserPending, authorizationUrl = flow.authorizationUrl)
        }

    fun pollBrowserHub() = hubStep(HubLoginUiState.Step.BrowserPending) {
        val flow = checkNotNull(browserFlow)
        check(flow.expiresAt > System.currentTimeMillis()) { "浏览器授权已过期，请重新登录" }
        val signed = withContext(Dispatchers.IO) { hub.pollStarpostBrowserHub(starpostBase, flow.requestId, verifier, flow.idField) }
        if (signed != null) finishHub(signed) else hubState.update { it.copy(message = "等待浏览器授权") }
    }

    private fun HubAttempt.finishHub(result: FfaHubClient.SignedIn) {
        val session = FfaHubAuthDriver.starpostSession(result, starpostBase)
        sessions.completeLogin(ticket, JSONArray().put(session))
        hubAttempt = null
        hubState.value = HubLoginUiState(completed = true)
    }
}
