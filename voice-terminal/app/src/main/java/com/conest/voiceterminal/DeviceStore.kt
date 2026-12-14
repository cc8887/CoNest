package com.conest.voiceterminal

import android.content.Context

internal data class DeviceConfig(
    val url: String,
    val autoDiscover: Boolean,
    val keepScreenOn: Boolean,
    val terminalExpanded: Boolean,
    val serverId: String,
    val deviceId: String,
    val deviceToken: String,
    val certFingerprint: String,
)

internal object DeviceStore {
    private const val PREFS = "conest_device"
    const val DEFAULT_URL = "ws://127.0.0.1:18765"

    @JvmStatic
    fun read(context: Context): DeviceConfig {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return DeviceConfig(
            url = prefs.getString("url", DEFAULT_URL) ?: DEFAULT_URL,
            autoDiscover = prefs.getBoolean("auto_discover", true),
            keepScreenOn = prefs.getBoolean("keep_screen_on", false),
            terminalExpanded = prefs.getBoolean("terminal_expanded", false),
            serverId = prefs.getString("server_id", "") ?: "",
            deviceId = prefs.getString("device_id", "") ?: "",
            deviceToken = prefs.getString("device_token", "") ?: "",
            certFingerprint = prefs.getString("cert_fp", "") ?: "",
        )
    }

    @JvmStatic
    fun saveTerminalExpanded(context: Context, expanded: Boolean) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putBoolean("terminal_expanded", expanded)
            .apply()
    }

    @JvmStatic
    fun saveSettings(context: Context, url: String, autoDiscover: Boolean, keepScreenOn: Boolean) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val previousUrl = prefs.getString("url", DEFAULT_URL)
        val editor = prefs.edit()
            .putString("url", url)
            .putBoolean("auto_discover", autoDiscover)
            .putBoolean("keep_screen_on", keepScreenOn)
        if (!autoDiscover && previousUrl != null && previousUrl != url) {
            // A manually entered endpoint is a different server: drop its token, identity and certificate pin.
            editor.remove("device_token").remove("device_id").remove("server_id").remove("cert_fp")
        }
        editor.apply()
    }

    @JvmStatic
    fun updateResolvedUrl(context: Context, url: String, serverId: String, certFingerprint: String) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val editor = prefs.edit().putString("url", url)
        if (serverId.isNotBlank()) editor.putString("server_id", serverId)
        if (certFingerprint.isNotBlank()) editor.putString("cert_fp", certFingerprint)
        editor.apply()
    }

    @JvmStatic
    fun updateServerId(context: Context, serverId: String) {
        if (serverId.isBlank()) return
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("server_id", serverId).apply()
    }

    @JvmStatic
    fun savePairing(context: Context, serverId: String, deviceId: String, token: String) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("server_id", serverId)
            .putString("device_id", deviceId)
            .putString("device_token", token)
            .apply()
    }

    @JvmStatic
    fun clearPairing(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .remove("device_id")
            .remove("device_token")
            .apply()
    }
}
