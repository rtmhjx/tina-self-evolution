package net.tina.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Proxy
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager

/**
 * Automatic pinned-TLS LAN direct transport negotiated through the Aliyun CooDock cloud channel.
 *
 * The server-signed `lanDirect` descriptor arrives from `/dock/v1/channel/session` and carries the
 * desktop's local HTTPS endpoints, short-lived `lanToken`, and exact leaf certificate SHA-256
 * fingerprint. No manual LAN IP entry or CA trust-store change is needed; any LAN failure silently
 * falls back to the Aliyun cloud relay.
 */
object CooDockLanDirect {
    private val HEX_64 = Regex("[a-f0-9]{64}")
    private val TOKEN_43 = Regex("[A-Za-z0-9_-]{43}")
    private val INSTALL_ID = Regex("[A-Za-z0-9_-]{1,128}")
    private val LOCAL_HOST = Regex("[a-zA-Z0-9-]{1,63}\\.local")
    private const val MAX_DESCRIPTOR_TTL_MS = 120_000L
    private const val PROBE_TIMEOUT_MS = 850
    private const val REQUEST_CONNECT_TIMEOUT_MS = 2500
    private const val REQUEST_READ_TIMEOUT_MS = 12_000
    private const val MAX_RESPONSE_BYTES = 16 * 1024 * 1024

    data class LanDescriptor(
        val installationId: String,
        val routeEpoch: Long,
        val fingerprint: String,
        val expiresAt: Long,
        val ticket: String,
        val endpoints: List<URL>,
        val hostName: String,
    ) {
        fun matchesHealth(botId: String, reply: JSONObject): Boolean =
            reply.optBoolean("ok") &&
                reply.optString("botId") == botId &&
                reply.optString("installationId") == installationId &&
                reply.optLong("routeEpoch", -1L) == routeEpoch &&
                reply.optString("serverFingerprint") == fingerprint
    }

    data class ActiveTarget(
        val botId: String,
        val descriptor: LanDescriptor,
        val origin: URL,
        val tls: SSLSocketFactory,
    )

    data class HttpReply(val status: Int, val body: String)

    private val desired = ConcurrentHashMap<String, LanDescriptor>()
    private val verified = ConcurrentHashMap<String, ActiveTarget>()
    private val probing = ConcurrentHashMap<String, Long>()
    private val probePool = Executors.newCachedThreadPool { task ->
        Thread(task, "coodock-lan-direct-probe").apply { isDaemon = true }
    }

    @JvmStatic
    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @JvmStatic
    fun isPrivateIPv4(value: String): Boolean {
        val parts = value.split('.')
        if (parts.size != 4) return false
        val octets = parts.map { it.toIntOrNull() ?: return false }
        if (octets.any { it !in 0..255 }) return false
        return octets[0] == 10 ||
            (octets[0] == 192 && octets[1] == 168) ||
            (octets[0] == 172 && octets[1] in 16..31)
    }

    @JvmStatic
    fun parseDescriptor(raw: JSONObject?, now: Long = System.currentTimeMillis()): LanDescriptor? {
        if (raw == null || raw.optInt("version") != 1) return null
        val installationId = raw.optString("installationId")
        val routeEpoch = raw.optLong("routeEpoch", -1L)
        val fingerprint = raw.optString("serverFingerprint")
        val expiresAt = raw.optLong("expiresAt", 0L)
        val ticket = raw.optString("lanToken")
        if (!INSTALL_ID.matches(installationId) || routeEpoch < 0L || !HEX_64.matches(fingerprint) ||
            expiresAt <= now || expiresAt > now + MAX_DESCRIPTOR_TTL_MS || !TOKEN_43.matches(ticket)
        ) return null
        val rows = raw.optJSONArray("endpoints") ?: JSONArray()
        val parsed = mutableListOf<Pair<Int, URL>>()
        for (i in 0 until minOf(rows.length(), 8)) {
            val row = rows.optJSONObject(i) ?: continue
            val url = runCatching { URL(row.optString("url")) }.getOrNull() ?: continue
            val validHost = isPrivateIPv4(url.host) || LOCAL_HOST.matches(url.host)
            val validPort = url.port == -1 || url.port in 1..65535
            if (url.protocol == "https" && url.userInfo == null && url.query == null && url.ref == null &&
                url.path in setOf("", "/") && validPort && validHost
            ) {
                parsed += row.optInt("priority", 100) to url
            }
        }
        val endpoints = parsed.sortedBy { it.first }.map { it.second }.distinct()
        val hostName = raw.optString("hostName").trim().take(64)
        if (endpoints.isEmpty() || hostName.isEmpty()) return null
        return LanDescriptor(installationId, routeEpoch, fingerprint, expiresAt, ticket, endpoints, hostName)
    }

    @JvmStatic
    fun pinnedTls(fingerprint: String): SSLSocketFactory {
        val trust = object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) =
                throw CertificateException("LAN client certificates are not accepted")
            override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
                val leaf = chain?.firstOrNull() ?: throw CertificateException("Missing CooDock LAN certificate")
                leaf.checkValidity()
                if (sha256Hex(leaf.encoded) != fingerprint) {
                    throw CertificateException("CooDock LAN certificate fingerprint mismatch")
                }
            }
        }
        return SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory
    }

    @JvmStatic
    fun configure(botId: String, rawDescriptor: JSONObject?, probeAsync: Boolean = true): LanDescriptor? {
        val descriptor = parseDescriptor(rawDescriptor)
        if (descriptor == null) {
            clear(botId)
            return null
        }
        val previous = desired.put(botId, descriptor)
        val current = verified[botId]
        val unchangedIdentity = previous != null &&
            previous.installationId == descriptor.installationId &&
            previous.routeEpoch == descriptor.routeEpoch &&
            previous.fingerprint == descriptor.fingerprint
        if (!unchangedIdentity) {
            verified.remove(botId)
        } else if (current != null && descriptor.endpoints.contains(current.origin)) {
            verified[botId] = current.copy(descriptor = descriptor)
            return descriptor
        }
        if (probeAsync) scheduleProbe(botId, descriptor)
        return descriptor
    }

    private fun scheduleProbe(botId: String, descriptor: LanDescriptor) {
        val now = System.currentTimeMillis()
        val last = probing[botId] ?: 0L
        if (now - last < 2000L && verified.containsKey(botId)) return
        probing[botId] = now
        probePool.execute {
            runCatching { probeAndSelect(botId, descriptor) }
        }
    }

    @JvmStatic
    fun probeAndSelect(botId: String, descriptor: LanDescriptor, now: Long = System.currentTimeMillis()): ActiveTarget? {
        if (descriptor.expiresAt <= now) {
            invalidate(botId, descriptor)
            return null
        }
        val tls = pinnedTls(descriptor.fingerprint)
        for (endpoint in descriptor.endpoints) {
            val candidate = ActiveTarget(botId, descriptor, endpoint, tls)
            val reply = runCatching {
                execute(candidate, "GET", "/v1/lan/health", null, PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS, 8192)
            }.getOrNull() ?: continue
            if (reply.status in 200..299) {
                val json = runCatching { JSONObject(reply.body) }.getOrNull()
                if (json != null && descriptor.matchesHealth(botId, json)) {
                    if (desired[botId]?.fingerprint == descriptor.fingerprint &&
                        desired[botId]?.installationId == descriptor.installationId
                    ) {
                        verified[botId] = candidate
                    }
                    return candidate
                }
            }
        }
        invalidate(botId, descriptor)
        return null
    }

    @JvmStatic
    fun activeTarget(botId: String, now: Long = System.currentTimeMillis()): ActiveTarget? {
        val target = verified[botId] ?: return null
        if (target.descriptor.expiresAt <= now) {
            verified.remove(botId, target)
            return null
        }
        return target
    }

    @JvmStatic
    fun isActive(botId: String): Boolean = activeTarget(botId) != null

    @JvmStatic
    fun activeEndpoint(botId: String): String = activeTarget(botId)?.origin?.toString().orEmpty()

    @JvmStatic
    fun activeHostName(botId: String): String = activeTarget(botId)?.descriptor?.hostName.orEmpty()

    @JvmStatic
    fun invalidate(botId: String, descriptor: LanDescriptor? = null) {
        if (descriptor == null) verified.remove(botId)
        else {
            val current = verified[botId]
            if (current != null && current.descriptor == descriptor) verified.remove(botId, current)
        }
    }

    @JvmStatic
    fun clear(botId: String) {
        desired.remove(botId)
        verified.remove(botId)
        probing.remove(botId)
    }

    @JvmStatic
    fun clearAll() {
        desired.clear()
        verified.clear()
        probing.clear()
    }

    @JvmStatic
    fun reprobeAll() {
        for ((botId, descriptor) in desired) {
            if (descriptor.expiresAt > System.currentTimeMillis()) {
                scheduleProbe(botId, descriptor)
            } else {
                clear(botId)
            }
        }
    }

    @Throws(IOException::class)
    fun execute(
        target: ActiveTarget,
        method: String,
        path: String,
        body: JSONObject? = null,
        connectTimeoutMs: Int = REQUEST_CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = REQUEST_READ_TIMEOUT_MS,
        maxBytes: Int = MAX_RESPONSE_BYTES,
    ): HttpReply {
        if (!path.startsWith("/") || path.startsWith("//") || path.indexOf('\\') >= 0 ||
            path.indexOf('\r') >= 0 || path.indexOf('\n') >= 0
        ) throw IOException("Invalid LAN path")
        val source = target.origin
        val ip = if (!source.host.endsWith(".local")) source.host else {
            InetAddress.getAllByName(source.host)
                .filterIsInstance<Inet4Address>()
                .firstOrNull { isPrivateIPv4(it.hostAddress.orEmpty()) }
                ?.hostAddress ?: throw IOException("No private IPv4 address for ${source.host}")
        }
        val url = URL("https", ip, source.port, path)
        val conn = url.openConnection(Proxy.NO_PROXY) as HttpsURLConnection
        try {
            conn.sslSocketFactory = target.tls
            conn.hostnameVerifier = HostnameVerifier { _, session ->
                runCatching { sha256Hex(session.peerCertificates.first().encoded) == target.descriptor.fingerprint }
                    .getOrDefault(false)
            }
            conn.instanceFollowRedirects = false
            conn.requestMethod = method
            conn.connectTimeout = connectTimeoutMs
            conn.readTimeout = readTimeoutMs
            conn.setRequestProperty("Authorization", "Bearer ${target.descriptor.ticket}")
            conn.setRequestProperty("Accept", "application/json")
            if (body != null) {
                val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
                conn.doOutput = true
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(bytes) }
            }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = readLimited(stream, maxBytes)
            return HttpReply(status, text)
        } finally {
            conn.disconnect()
        }
    }

    private fun readLimited(stream: InputStream?, maxBytes: Int): String {
        if (stream == null) return ""
        stream.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (out.size() + n > maxBytes) throw IOException("LAN response exceeds limit")
                out.write(buf, 0, n)
            }
            return out.toString(StandardCharsets.UTF_8.name())
        }
    }
}
