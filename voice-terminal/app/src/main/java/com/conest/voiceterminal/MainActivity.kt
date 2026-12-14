package com.conest.voiceterminal

import android.Manifest
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import okhttp3.Request

class MainActivity : ComponentActivity() {
    private var homeResumed by mutableStateOf(false)
    private var terminalExpanded by mutableStateOf(false)
    private val pixelTypeface by lazy { resources.getFont(R.font.fusion_pixel_12px_monospaced_zh_hans) }
    private val settingsTextSize get() = if (resources.configuration.smallestScreenWidthDp >= 600) 20f else 13f
    private val permissionRequest = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCapture()
        else AlertDialog.Builder(this)
            .setCustomTitle(dialogTitle("> ERR // 权限未授予"))
            .setPositiveButton("关闭", null)
            .create().apply {
                setOnShowListener { applyPixelDialogStyle(this) }
                show()
            }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        migrateLegacyPreferences()
        terminalExpanded = DeviceStore.read(this).terminalExpanded
        applyScreenPreference()
        if (Build.VERSION.SDK_INT in 28..34) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT in 30..34) window.setDecorFitsSystemWindows(false)
        setContent {
            TerminalHome(
                visible = homeResumed,
                terminalExpanded = terminalExpanded,
                onToggleMorph = ::toggleMorph,
                onTap = ::tapOrb,
                onMute = ::holdOrb,
                onSettings = ::showConnectionSettings,
            )
        }
        showFullscreen()
    }

    private fun migrateLegacyPreferences() {
        val legacy = getPreferences(MODE_PRIVATE)
        if (!legacy.contains("url") && !legacy.contains("keep_screen_on")) return
        val current = DeviceStore.read(this)
        val legacyUrl = legacy.getString("url", current.url) ?: current.url
        val legacyKeep = legacy.getBoolean("keep_screen_on", current.keepScreenOn)
        DeviceStore.saveSettings(this, legacyUrl, current.autoDiscover, legacyKeep)
        legacy.edit().clear().apply()
    }

    private fun toggleMorph() {
        val next = !terminalExpanded
        terminalExpanded = next
        DeviceStore.saveTerminalExpanded(this, next)
        window.decorView.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }

    private fun tapOrb() {
        when {
            !VoiceService.isRunning() -> startCapture()
            VoiceService.canInterruptReply() -> VoiceService.interruptReply()
            VoiceService.orbState() == VoiceSessionController.OrbState.PAIRING -> VoiceService.refreshPairingCode()
            VoiceService.orbState() == VoiceSessionController.OrbState.MUTED -> VoiceService.toggleMute()
        }
    }

    private fun holdOrb() {
        if (VoiceService.toggleMute()) window.decorView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    }

    private fun applyScreenPreference() {
        val flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        if (DeviceStore.read(this).keepScreenOn) window.addFlags(flag)
        else window.clearFlags(flag)
    }

    private fun pixelBoxDrawable(fillColor: Int, strokeColor: Int, strokeDp: Int = 1) = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = 0f
        setColor(fillColor)
        setStroke(dp(strokeDp).coerceAtLeast(1), strokeColor)
    }

    private fun stylePixelActionButton(btn: Button, accent: Int = 0xff34f5c5.toInt()) {
        btn.typeface = pixelTypeface
        btn.textSize = settingsTextSize
        btn.isAllCaps = false
        btn.setTextColor(accent)
        btn.background = pixelBoxDrawable(0xff09191c.toInt(), 0xff23585e.toInt(), 1)
        btn.setPadding(dp(14), dp(8), dp(14), dp(8))
    }

    private fun showConnectionSettings() {
        val current = DeviceStore.read(this)
        val gap = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(8) }

        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(8), dp(22), dp(12))
        }
        val autoDiscover = CheckBox(this).apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xffeaf7f4.toInt())
            buttonTintList = ColorStateList.valueOf(0xff34f5c5.toInt())
            text = "局域网自动发现 (mDNS _conest._tcp)"
            isChecked = current.autoDiscover
        }
        form.addView(autoDiscover)

        val address = EditText(this).apply {
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xffeaf7f4.toInt())
            setHintTextColor(0xff5a7d78.toInt())
            background = pixelBoxDrawable(0xff030809.toInt(), 0xff23585e.toInt(), 1)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            hint = "WebSocket 地址（自动发现时作为备用）"
            setText(current.url)
            setSelectAllOnFocus(true)
        }
        form.addView(address, gap)

        val discoveryStatus = TextView(this).apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xff9ec2bc.toInt())
            text = if (current.deviceId.isNotBlank()) {
                "> 已配对设备：${current.deviceId}"
            } else {
                "> 尚未绑定成员（连接后自动显示 6 位配对码）"
            }
        }
        form.addView(discoveryStatus, gap)

        val scanButton = Button(this).apply {
            stylePixelActionButton(this)
            text = "[ 立即扫描局域网 CoNest ]"
            setOnClickListener {
                isEnabled = false
                discoveryStatus.text = "> 正在通过 mDNS 扫描 _conest._tcp…"
                LanLocator.discover(this@MainActivity, 3200L, null) { found ->
                    runOnUiThread {
                        isEnabled = true
                        if (found.isEmpty()) {
                            discoveryStatus.text = "> 未发现局域网广播，请检查同一 Wi-Fi 或手动填写地址"
                        } else {
                            val first = found.first()
                            address.setText(first.url)
                            autoDiscover.isChecked = true
                            DeviceStore.updateResolvedUrl(this@MainActivity, first.url, first.serverId, first.certFingerprint)
                            discoveryStatus.text = "> 已发现 ${first.name} (${first.url})"
                        }
                    }
                }
            }
        }
        form.addView(scanButton, gap)

        val validation = TextView(this).apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xffff6b81.toInt())
            text = "! 请输入有效的 ws:// 或 wss:// 地址"
            visibility = View.GONE
        }
        form.addView(validation, gap)

        val keepScreenOn = CheckBox(this).apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xffeaf7f4.toInt())
            buttonTintList = ColorStateList.valueOf(0xff34f5c5.toInt())
            text = "屏幕常亮"
            isChecked = current.keepScreenOn
        }
        form.addView(keepScreenOn, gap)

        if (current.deviceToken.isNotBlank()) {
            form.addView(Button(this).apply {
                stylePixelActionButton(this, 0xffffbe55.toInt())
                text = "[ 清除本机配对凭证 ]"
                setOnClickListener {
                    DeviceStore.clearPairing(this@MainActivity)
                    discoveryStatus.text = "> 本机配对已清除，下次连接将重新获取 6 位配对码"
                }
            }, gap)
        }

        form.addView(Button(this).apply {
            stylePixelActionButton(this, 0xff9ec2bc.toInt())
            text = "[ 电池优化设置 ]"
            setOnClickListener { openBatterySettings() }
        }, gap)

        val dialog = AlertDialog.Builder(this)
            .setCustomTitle(dialogTitle("> SYS.CFG // 连接设置"))
            .setView(form)
            .setNegativeButton("取消", null)
            .setPositiveButton("保存", null)
        if (VoiceService.isRunning()) {
            form.addView(TextView(this).apply {
                typeface = pixelTypeface
                textSize = settingsTextSize
                setTextColor(0xff5a7d78.toInt())
                text = "> 新地址在下次开启聆听时生效。"
            }, gap)
            dialog.setNeutralButton("结束会话") { _, _ -> stopService(Intent(this, VoiceService::class.java)) }
        }
        dialog.create().apply {
            setOnShowListener {
                applyPixelDialogStyle(this)
                window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
                getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                    val url = address.text.toString().trim()
                    if (!validAddress(url)) {
                        validation.visibility = View.VISIBLE
                    } else {
                        DeviceStore.saveSettings(this@MainActivity, url, autoDiscover.isChecked, keepScreenOn.isChecked)
                        applyScreenPreference()
                        dismiss()
                    }
                }
            }
            show()
        }
    }

    private fun openBatterySettings() {
        try {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        } catch (_: ActivityNotFoundException) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        }
    }

    private fun dialogTitle(title: String) = TextView(this).apply {
        text = title
        typeface = pixelTypeface
        textSize = if (resources.configuration.smallestScreenWidthDp >= 600) 24f else 18f
        setTextColor(0xff34f5c5.toInt())
        setPadding(dp(22), dp(18), dp(22), dp(8))
    }

    private fun applyPixelDialogStyle(dialog: AlertDialog) {
        dialog.window?.setBackgroundDrawable(pixelBoxDrawable(0xff061012.toInt(), 0xff23585e.toInt(), 2))
        dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xff34f5c5.toInt())
        }
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xff9ec2bc.toInt())
        }
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL)?.apply {
            typeface = pixelTypeface
            textSize = settingsTextSize
            setTextColor(0xffff6b81.toInt())
        }
    }

    private fun validAddress(url: String): Boolean {
        if (!url.startsWith("ws://", true) && !url.startsWith("wss://", true)) return false
        return runCatching { Request.Builder().url(url) }.isSuccess
    }

    private fun startCapture() {
        val cfg = DeviceStore.read(this)
        if (!validAddress(cfg.url)) { showConnectionSettings(); return }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permissionRequest.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            permissionRequest.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        startForegroundService(Intent(this, VoiceService::class.java).putExtra("url", cfg.url))
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) showFullscreen()
    }

    @Suppress("DEPRECATION")
    private fun showFullscreen() {
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.apply {
                systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsets.Type.systemBars())
            }
        } else {
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        }
    }

    override fun onResume() {
        super.onResume()
        homeResumed = true
    }

    override fun onPause() {
        homeResumed = false
        super.onPause()
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
}
