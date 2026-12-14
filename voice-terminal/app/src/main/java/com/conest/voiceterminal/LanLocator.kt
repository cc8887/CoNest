package com.conest.voiceterminal

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.util.Log
import java.net.Inet6Address
import java.nio.charset.StandardCharsets
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal data class DiscoveredGateway(
    val name: String,
    val url: String,
    val serverId: String,
    val tls: Boolean,
    val certFingerprint: String,
)

/**
 * Zero-dependency LAN discovery using Android's built-in `NsdManager` (`_conest._tcp.`) and a short-lived
 * `WifiManager.MulticastLock` acquired only during the discovery window to avoid idle battery drain.
 */
internal object LanLocator {
    private const val TAG = "CoNestLan"
    private const val SERVICE_TYPE = "_conest._tcp."
    private val worker = Executors.newSingleThreadScheduledExecutor()

    @JvmStatic
    fun discoverBlocking(context: Context, timeoutMs: Long, targetServerId: String?): List<DiscoveredGateway> {
        val latch = java.util.concurrent.CountDownLatch(1)
        var out: List<DiscoveredGateway> = emptyList()
        discover(context, timeoutMs, targetServerId) { found ->
            out = found
            latch.countDown()
        }
        latch.await(timeoutMs + 1500L, TimeUnit.MILLISECONDS)
        return out
    }

    @JvmStatic
    fun discover(
        context: Context,
        timeoutMs: Long = 3500L,
        targetServerId: String? = null,
        onComplete: (List<DiscoveredGateway>) -> Unit,
    ) {
        val app = context.applicationContext
        val nsd = app.getSystemService(Context.NSD_SERVICE) as? NsdManager
        if (nsd == null) {
            onComplete(emptyList())
            return
        }
        val wifi = app.getSystemService(WifiManager::class.java)
        val lock = runCatching {
            wifi?.createMulticastLock("CoNest:MdnsDiscovery")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        }.getOrNull()

        val finished = AtomicBoolean(false)
        val results = ConcurrentHashMap<String, DiscoveredGateway>()
        val resolveQueue = ArrayDeque<NsdServiceInfo>()
        var resolving = false
        val queueLock = Any()

        lateinit var discoveryListener: NsdManager.DiscoveryListener

        fun finish() {
            if (!finished.compareAndSet(false, true)) return
            runCatching { nsd.stopServiceDiscovery(discoveryListener) }
            runCatching { if (lock?.isHeld == true) lock.release() }
            onComplete(results.values.sortedBy { it.name })
        }

        @Suppress("DEPRECATION")
        fun drainResolveQueue() {
            val next: NsdServiceInfo = synchronized(queueLock) {
                if (resolving || finished.get() || resolveQueue.isEmpty()) return
                resolving = true
                resolveQueue.removeFirst()
            }
            nsd.resolveService(next, object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                    Log.w(TAG, "mDNS resolve failed for ${serviceInfo.serviceName}: $errorCode")
                    synchronized(queueLock) { resolving = false }
                    drainResolveQueue()
                }

                override fun onServiceResolved(resolved: NsdServiceInfo) {
                    parseGateway(resolved)?.let { gateway ->
                        results[gateway.url] = gateway
                        Log.i(TAG, "mDNS discovered ${gateway.name} -> ${gateway.url} (sid=${gateway.serverId})")
                        if (!targetServerId.isNullOrBlank() && gateway.serverId == targetServerId) {
                            finish()
                            return
                        }
                    }
                    synchronized(queueLock) { resolving = false }
                    drainResolveQueue()
                }
            })
        }

        discoveryListener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {
                Log.i(TAG, "mDNS discovery started for $regType")
            }

            override fun onServiceFound(service: NsdServiceInfo) {
                if (finished.get()) return
                synchronized(queueLock) { resolveQueue.addLast(service) }
                drainResolveQueue()
            }

            override fun onServiceLost(service: NsdServiceInfo) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "mDNS start discovery failed: $errorCode")
                finish()
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }

        try {
            nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discoveryListener)
            worker.schedule({ finish() }, timeoutMs, TimeUnit.MILLISECONDS)
        } catch (e: RuntimeException) {
            Log.w(TAG, "mDNS discovery unavailable", e)
            finish()
        }
    }

    @Suppress("DEPRECATION")
    private fun parseGateway(info: NsdServiceInfo): DiscoveredGateway? {
        val address = info.host ?: return null
        // Skip bare link-local IPv6 addresses without an interface scope ID when resolving LAN WebSockets.
        if (address is Inet6Address && address.isLinkLocalAddress && address.scopedInterface == null && address.scopeId == 0) {
            return null
        }
        val hostText = address.hostAddress ?: return null
        val port = info.port
        if (port <= 0) return null
        val attrs = info.attributes ?: emptyMap()
        fun txt(key: String): String = attrs[key]?.let { String(it, StandardCharsets.UTF_8).trim() } ?: ""
        val tls = txt("tls") == "1"
        val path = txt("path").let { if (it.startsWith("/")) it else "/lan/ws" }
        val sid = txt("sid")
        val fp = txt("fp")
        val formattedHost = if (hostText.contains(":") && !hostText.startsWith("[")) "[$hostText]" else hostText
        val scheme = if (tls) "wss" else "ws"
        return DiscoveredGateway(
            name = info.serviceName ?: "CoNest",
            url = "$scheme://$formattedHost:$port$path",
            serverId = sid,
            tls = tls,
            certFingerprint = fp,
        )
    }
}
