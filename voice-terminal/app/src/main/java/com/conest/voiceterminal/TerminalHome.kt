package com.conest.voiceterminal

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.calculateEndPadding
import androidx.compose.foundation.layout.calculateStartPadding
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import com.conest.voiceterminal.VoiceSessionController.EntryKind
import com.conest.voiceterminal.VoiceSessionController.OrbState
import com.conest.voiceterminal.VoiceSessionController.VoiceDialogueItem
import com.conest.voiceterminal.VoiceSessionController.VoicePickup
import kotlinx.coroutines.delay
import java.util.Locale

private object TerminalTypography {
    val pixel = FontFamily(Font(R.font.fusion_pixel_12px_monospaced_zh_hans))
    val micro = TextStyle(fontFamily = pixel, fontSize = 12.sp, letterSpacing = 1.2.sp, color = CyberPalette.InkSoft)
    val body = TextStyle(fontFamily = pixel, fontSize = 15.sp, lineHeight = 22.sp, letterSpacing = 1.2.sp, color = CyberPalette.InkBright)
    val status = TextStyle(fontFamily = pixel, fontSize = 24.sp, letterSpacing = 3.sp, color = CyberPalette.InkBright)
    val pairingCode = TextStyle(
        fontFamily = pixel,
        fontSize = 32.sp,
        letterSpacing = 5.sp,
        color = CyberPalette.PairingGold,
        textAlign = TextAlign.Center,
    )
}

private data class VoiceFrame(
    val state: OrbState,
    val level: Float,
    val running: Boolean,
    val connected: Boolean,
    val canInterrupt: Boolean,
    val pairingCode: String,
    val caption: String,
    val dialogue: List<VoiceDialogueItem>,
    val speakerLabel: String,
    val pickups: List<VoicePickup>,
)

private fun voiceFrame(): VoiceFrame {
    val state = VoiceService.orbState()
    return VoiceFrame(
        state = state,
        level = VoiceService.orbLevel(state),
        running = VoiceService.isRunning(),
        connected = VoiceService.isConnected(),
        canInterrupt = VoiceService.canInterruptReply(),
        pairingCode = VoiceService.pairingCode(),
        caption = VoiceService.orbCaption(state),
        dialogue = VoiceService.dialogueItems(),
        speakerLabel = VoiceService.speakerLabel(),
        pickups = VoiceService.voicePickups(),
    )
}

@Composable
internal fun TerminalHome(
    visible: Boolean,
    terminalExpanded: Boolean,
    onToggleMorph: () -> Unit,
    onTap: () -> Unit,
    onMute: () -> Unit,
    onSettings: () -> Unit,
) {
    var voice by remember { mutableStateOf(voiceFrame()) }
    var tick by remember { mutableIntStateOf(0) }
    var showingPickup by remember { mutableStateOf(false) }
    val currentTap by rememberUpdatedState(onTap)
    val currentMute by rememberUpdatedState(onMute)
    val desktop = LocalConfiguration.current.smallestScreenWidthDp >= 600

    LaunchedEffect(visible) {
        if (!visible) return@LaunchedEffect
        while (true) {
            voice = voiceFrame()
            tick = (tick + 1) and 0x3fffffff
            delay(45)
        }
    }

    val accent = CyberPalette.accentFor(voice.state)
    LaunchedEffect(voice.pickups.isEmpty()) { if (voice.pickups.isEmpty()) showingPickup = false }
    if (showingPickup && voice.pickups.isNotEmpty()) PickupDialog(voice.pickups) { showingPickup = false }

    BoxWithConstraints(Modifier.fillMaxSize().background(CyberPalette.VoidBg)) {
        val cutout = WindowInsets.displayCutout.asPaddingValues()
        val direction = LocalLayoutDirection.current
        val safeRight = cutout.calculateRightPadding(direction)
        val sidePad = maxOf(if (desktop) 28.dp else 18.dp, cutout.calculateStartPadding(direction), cutout.calculateEndPadding(direction))
        val topPad = cutout.calculateTopPadding() + maxOf(16.dp, maxHeight * 0.025f)
        val bottomPad = cutout.calculateBottomPadding() + (if (desktop) 22.dp else 16.dp)

        val usableHeight = (maxHeight - topPad - bottomPad).coerceAtLeast(200.dp)
        val hasPairing = voice.pairingCode.isNotBlank()

        // Lock dockHeight, orbStage, and orbTop strictly to `terminalExpanded` and current viewport bounds
        // (never state-dependent!) so the circle's center stays rock-solid across all states and arbitrary window sizes.
        val targetDockH = if (terminalExpanded) {
            val maxDock = (usableHeight - 156.dp).coerceAtLeast(96.dp)
            val minDock = minOf(if (desktop) 240.dp else 192.dp, maxDock)
            (usableHeight * (if (desktop) 0.52f else 0.54f)).coerceIn(minDock, maxDock)
        } else {
            minOf(if (desktop) 126.dp else 96.dp, usableHeight * 0.34f)
        }
        val dockHeight by animateDpAsState(targetValue = targetDockH, animationSpec = tween(250), label = "dockHeight")

        val upperRegionH = (usableHeight - dockHeight - (if (desktop) 16.dp else 10.dp)).coerceAtLeast(120.dp)
        // Always reserve consistent space for status + optional pairing keycard so orb center stays rock-solid across all states.
        val fixedReadoutReserve = if (terminalExpanded) {
            minOf(if (desktop) 94.dp else 76.dp, upperRegionH * 0.42f)
        } else {
            minOf(if (desktop) 120.dp else 94.dp, upperRegionH * 0.38f)
        }
        val targetOrbStage = if (terminalExpanded) {
            minOf(
                maxWidth * (if (desktop) 0.36f else 0.42f),
                (upperRegionH - fixedReadoutReserve).coerceAtLeast(64.dp),
                if (desktop) 208.dp else 140.dp,
            )
        } else {
            minOf(
                maxWidth * (if (desktop) 0.74f else 0.80f),
                (upperRegionH - fixedReadoutReserve).coerceAtLeast(88.dp),
                if (desktop) 440.dp else 300.dp,
            )
        }
        val orbStage by animateDpAsState(targetValue = targetOrbStage, animationSpec = tween(250), label = "orbStage")

        val upperFreeSpace = (upperRegionH - orbStage - fixedReadoutReserve).coerceAtLeast(0.dp)
        val orbTop by animateDpAsState(
            targetValue = topPad + upperFreeSpace * (if (terminalExpanded) 0.42f else 0.52f),
            animationSpec = tween(250),
            label = "orbTop",
        )
        val readoutTop = orbTop + orbStage + (if (terminalExpanded) 4.dp else 10.dp)

        // 1. Unified Core Stage: DitherOrbView + PixelReactorHud share the EXACT same coordinate box
        // (prevents barrel-shader vertical offset between WebView orb and Compose rings!)
        val liveLevel = voice.level.coerceAtLeast(0f)
        Box(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .offset(y = orbTop)
                .size(orbStage),
            contentAlignment = Alignment.Center,
        ) {
            AndroidView(
                factory = ::DitherOrbView,
                modifier = Modifier.fillMaxSize(0.84f),
                onReset = null,
                onRelease = { it.destroy() },
                update = { orb ->
                    orb.update(voice.state.id, voice.level)
                    orb.setOrbVisible(visible)
                },
            )
            PixelReactorHud(
                state = voice.state,
                level = liveLevel,
                tick = tick,
                compact = terminalExpanded,
                desktop = desktop,
                modifier = Modifier.fillMaxSize(),
            )

            val tapLabel = when {
                !voice.running -> "开启聆听"
                voice.canInterrupt -> "打断回复"
                voice.state == OrbState.PAIRING -> "刷新配对码"
                voice.state == OrbState.MUTED -> "恢复聆听"
                else -> null
            }
            val holdLabel = if (voice.state == OrbState.MUTED) "恢复聆听" else "麦克风静音"
            Box(
                Modifier
                    .fillMaxSize(0.88f)
                    .pointerInput(Unit) {
                        detectTapGestures(onTap = { currentTap() }, onLongPress = { currentMute() })
                    }
                    .semantics {
                        contentDescription = "语音球"
                        role = Role.Button
                        if (tapLabel != null) onClick(tapLabel) { currentTap(); true }
                        if (voice.running) onLongClick(holdLabel) { currentMute(); true }
                    },
            )
        }

        // 2. CRT Barrel-Distorted Chrome Layer (settings button, state label, pairing keycard & bottom terminal)
        Box(Modifier.fillMaxSize().crtBarrelDistortion()) {
            val lampColor = when {
                voice.state == OrbState.PAIRING -> CyberPalette.PairingGold
                voice.connected -> CyberPalette.PhosphorMint
                voice.running -> CyberPalette.CyberAmber
                else -> CyberPalette.MutedSlate
            }
            Box(
                modifier = Modifier
                    .align(AbsoluteAlignment.TopRight)
                    .absoluteOffset(x = -safeRight - (if (desktop) 22.dp else 14.dp), y = topPad)
                    .clickable(
                        interactionSource = null,
                        indication = null,
                        role = Role.Button,
                        onClickLabel = "打开连接设置",
                        onClick = onSettings,
                    )
                    .padding(vertical = 4.dp)
                    .semantics {
                        contentDescription = if (voice.connected) "连接设置，已连接" else "连接设置，未连接"
                    },
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    modifier = Modifier
                        .border(1.dp, lampColor.copy(alpha = 0.55f))
                        .background(CyberPalette.PanelBg)
                        .padding(horizontal = if (desktop) 12.dp else 9.dp, vertical = if (desktop) 7.dp else 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(if (desktop) 8.dp else 6.dp),
                ) {
                    Box(Modifier.size(if (desktop) 7.dp else 5.dp).background(lampColor))
                    BasicText(
                        text = "设置",
                        style = TerminalTypography.micro.copy(
                            fontSize = if (desktop) 15.sp else 12.sp,
                            color = CyberPalette.InkSoft,
                        ),
                        maxLines = 1,
                    )
                }
            }

            Column(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .offset(y = readoutTop)
                    .padding(horizontal = sidePad)
                    .fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(if (terminalExpanded) 6.dp else 10.dp),
            ) {
                PixelStateLabel(
                    state = voice.state,
                    accent = accent,
                    compact = terminalExpanded,
                    desktop = desktop,
                )

                if (voice.speakerLabel.isNotBlank() && (voice.state == OrbState.THINKING || voice.state == OrbState.SPEAKING)) {
                    BasicText(voice.speakerLabel, style = TerminalTypography.micro)
                }

                if (hasPairing) {
                    PixelPairingKeycard(
                        code = voice.pairingCode,
                        compact = terminalExpanded,
                        desktop = desktop,
                    )
                }
                if (voice.pickups.isNotEmpty()) {
                    BasicText("扫码取件 (${voice.pickups.size})", Modifier
                        .clickable(role = Role.Button) { showingPickup = true }
                        .border(1.dp, CyberPalette.PairingGold)
                        .background(CyberPalette.PanelBg)
                        .padding(horizontal = 14.dp, vertical = 10.dp), TerminalTypography.body)
                }
            }

            PixelVoiceDialogueDock(
                voice = voice,
                accent = accent,
                expanded = terminalExpanded,
                desktop = desktop,
                onToggleMorph = onToggleMorph,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(start = sidePad, end = sidePad, bottom = bottomPad)
                    .fillMaxWidth()
                    .height(dockHeight),
            )
        }

        // 3. Topmost Full-Screen CRT Post-Processing Layer (heavy bowed scanlines, rolling phosphor sweep, curved TV bezel & vignette)
        PixelCrtOverlay(
            state = voice.state,
            tick = tick,
            desktop = desktop,
            modifier = Modifier.fillMaxSize(),
        )
    }
}

@Composable
private fun PickupDialog(pickups: List<VoicePickup>, onClose: () -> Unit) {
    var index by remember { mutableIntStateOf(pickups.lastIndex) }
    val selected = index.coerceIn(pickups.indices)
    val pickup = pickups[selected]
    val qr = remember(pickup.qr) {
        runCatching {
            val bytes = Base64.decode(pickup.qr.substringAfter(','), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }.getOrNull()
    }
    Dialog(onDismissRequest = onClose) {
        Column(Modifier.background(CyberPalette.PanelBg).border(1.dp, CyberPalette.PairingGold).padding(18.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            BasicText("语音工单取件 ${selected + 1}/${pickups.size}", style = TerminalTypography.body)
            if (qr != null) Image(qr, "本单领取二维码", Modifier.size(230.dp))
            else BasicText(pickup.url, style = TerminalTypography.micro)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                if (selected > 0) BasicText("上一单", Modifier.clickable(role = Role.Button) { index = selected - 1 }.padding(8.dp), TerminalTypography.body)
                if (selected < pickups.lastIndex) BasicText("下一单", Modifier.clickable(role = Role.Button) { index = selected + 1 }.padding(8.dp), TerminalTypography.body)
                BasicText("关闭", Modifier.clickable(role = Role.Button, onClick = onClose).padding(8.dp), TerminalTypography.body)
            }
        }
    }
}

@Composable
private fun PixelStateLabel(
    state: OrbState,
    accent: Color,
    compact: Boolean,
    desktop: Boolean,
) {
    val label = when (state) {
        OrbState.IDLE -> "待机"
        OrbState.CONNECTING -> "连接中"
        OrbState.PAIRING -> "待配对"
        OrbState.LISTENING -> "聆听中"
        OrbState.THINKING -> "思考中"
        OrbState.SPEAKING -> "回复中"
        OrbState.TURN_COMPLETE -> "本轮结束"
        OrbState.MUTED -> "已静音"
        OrbState.ERROR -> "异常"
    }
    val resting = state == OrbState.IDLE || state == OrbState.TURN_COMPLETE
    val fontSize = when {
        compact -> if (desktop) 24.sp else 18.sp
        desktop && !resting -> 34.sp
        else -> 24.sp
    }

    Row(
        modifier = Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.size(if (desktop) 9.dp else 7.dp).background(accent))
        BasicText(
            text = label,
            style = TerminalTypography.status.copy(
                fontSize = fontSize,
                color = if (resting) CyberPalette.InkBright.copy(alpha = 0.72f) else accent,
            ),
            maxLines = 1,
        )
    }
}

@Composable
private fun PixelPairingKeycard(
    code: String,
    compact: Boolean,
    desktop: Boolean,
) {
    Box(
        modifier = Modifier
            .pixelTerminalFrame(
                fill = Color(0xff141108),
                border = CyberPalette.PairingGold.copy(alpha = 0.55f),
                corner = CyberPalette.PairingGold,
                pixelSize = 2.dp,
            )
            .padding(
                horizontal = if (desktop) 24.dp else 18.dp,
                vertical = if (compact) 5.dp else (if (desktop) 9.dp else 6.dp),
            )
            .semantics { contentDescription = "6位配对码 $code" },
        contentAlignment = Alignment.Center,
    ) {
        BasicText(
            text = code,
            style = TerminalTypography.pairingCode.copy(
                fontSize = when {
                    compact -> if (desktop) 30.sp else 22.sp
                    desktop -> 40.sp
                    else -> 28.sp
                },
            ),
            maxLines = 1,
        )
    }
}

@Composable
private fun PixelVoiceDialogueDock(
    voice: VoiceFrame,
    accent: Color,
    expanded: Boolean,
    desktop: Boolean,
    onToggleMorph: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val headerSize = if (desktop) 15.sp else 12.sp
    val bodySize = if (desktop) 20.sp else 14.sp
    val bodyLineH = if (desktop) 28.sp else 20.sp
    val listState = rememberLazyListState()
    val items = voice.dialogue
    val latest = items.lastOrNull()

    LaunchedEffect(expanded, items.size, latest?.text, latest?.active) {
        if (expanded && items.isNotEmpty()) {
            listState.animateScrollToItem(items.size - 1)
        }
    }

    Column(
        modifier = modifier.pixelTerminalFrame(
            fill = CyberPalette.PanelBg,
            border = CyberPalette.BorderMid,
            corner = accent.copy(alpha = 0.85f),
            pixelSize = if (desktop) 3.dp else 2.dp,
        ),
    ) {
        // Single bottom header bar controlling expand / collapse
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(CyberPalette.PanelHeaderBg)
                .clickable(
                    role = Role.Button,
                    onClickLabel = if (expanded) "收起对话终端" else "展开对话终端",
                    onClick = onToggleMorph,
                )
                .padding(
                    horizontal = if (desktop) 16.dp else 12.dp,
                    vertical = if (desktop) 8.dp else 6.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            val countSuffix = if (items.isNotEmpty()) " · ${items.size}" else ""
            BasicText(
                text = "> 终端对话$countSuffix",
                style = TerminalTypography.micro.copy(fontSize = headerSize, color = accent),
                maxLines = 1,
            )
            BasicText(
                text = if (expanded) "收起 ▼" else "展开 ▲",
                style = TerminalTypography.micro.copy(fontSize = headerSize, color = CyberPalette.InkSoft),
                maxLines = 1,
            )
        }

        Box(Modifier.fillMaxWidth().height(1.dp).background(CyberPalette.BorderDim))

        if (!expanded) {
            // Collapsed Morph: Clean 1-2 line reserved terminal dialogue slot
            val summaryText = when {
                voice.caption.isNotBlank() -> voice.caption
                latest != null -> formatCollapsedEntry(latest)
                !voice.running -> "轻触上方核心开启对话"
                voice.state == OrbState.MUTED -> "麦克风已静音，轻触或长按核心恢复"
                voice.state == OrbState.CONNECTING -> "正在连接语音服务…"
                else -> "等待语音输入…"
            }
            val summaryColor = if (voice.caption.isNotBlank() || latest != null) {
                CyberPalette.InkBright
            } else {
                CyberPalette.InkSoft
            }
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clickable(
                        interactionSource = null,
                        indication = null,
                        onClick = onToggleMorph,
                    )
                    .padding(horizontal = if (desktop) 18.dp else 12.dp, vertical = if (desktop) 8.dp else 6.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                BasicText(
                    text = "> $summaryText",
                    style = TerminalTypography.body.copy(
                        fontSize = bodySize,
                        lineHeight = bodyLineH,
                        color = summaryColor,
                    ),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        } else {
            // Expanded Morph: Clean scrollable voice dialogue stream (no vertical volume bars)
            if (items.isEmpty()) {
                val emptyHint = when {
                    voice.caption.isNotBlank() -> voice.caption
                    !voice.running -> "轻触上方核心开启语音对话"
                    else -> "等待语音输入，对话记录将显示在此处"
                }
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = if (desktop) 18.dp else 14.dp, vertical = if (desktop) 14.dp else 12.dp),
                    contentAlignment = Alignment.TopStart,
                ) {
                    BasicText(
                        text = "> $emptyHint",
                        style = TerminalTypography.body.copy(
                            fontSize = bodySize,
                            lineHeight = bodyLineH,
                            color = CyberPalette.InkSoft,
                        ),
                    )
                }
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        horizontal = if (desktop) 16.dp else 12.dp,
                        vertical = if (desktop) 12.dp else 8.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(if (desktop) 10.dp else 8.dp),
                ) {
                    items(items, key = { it.id }) { item ->
                        DialogueEntryRow(
                            item = item,
                            desktop = desktop,
                            metaSize = headerSize,
                            bodySize = bodySize,
                            bodyLineH = bodyLineH,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DialogueEntryRow(
    item: VoiceDialogueItem,
    desktop: Boolean,
    metaSize: androidx.compose.ui.unit.TextUnit,
    bodySize: androidx.compose.ui.unit.TextUnit,
    bodyLineH: androidx.compose.ui.unit.TextUnit,
) {
    val (roleName, roleColor) = when (item.kind) {
        EntryKind.USER_VOICE -> "我" to CyberPalette.PhosphorMint
        EntryKind.ASSISTANT_VOICE -> "CoNest" to CyberPalette.HoloCyan
        EntryKind.TOOL_PROGRESS -> "处理中" to CyberPalette.CyberAmber
        EntryKind.SYSTEM_NOTICE -> "提醒" to CyberPalette.PairingGold
    }
    val durationTag = if ((item.kind == EntryKind.USER_VOICE || item.kind == EntryKind.ASSISTANT_VOICE) && item.durationMs > 0L) {
        " · 语音 ${formatDurationSec(item.durationMs)}"
    } else {
        ""
    }
    val interruptedTag = if (item.interrupted) " · 已打断" else ""
    val contentText = when {
        item.text.isNotBlank() -> item.text
        item.kind == EntryKind.USER_VOICE -> "[语音输入]"
        else -> "…"
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0xff071215)),
    ) {
        Box(
            modifier = Modifier
                .width(if (desktop) 3.dp else 2.dp)
                .fillMaxHeight()
                .background(roleColor),
        )
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = if (desktop) 12.dp else 10.dp, vertical = if (desktop) 8.dp else 6.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            BasicText(
                text = "$roleName$durationTag$interruptedTag",
                style = TerminalTypography.micro.copy(fontSize = metaSize, color = roleColor),
                maxLines = 1,
            )
            BasicText(
                text = "> $contentText",
                style = TerminalTypography.body.copy(
                    fontSize = bodySize,
                    lineHeight = bodyLineH,
                    color = if (item.text.isNotBlank()) CyberPalette.InkBright else CyberPalette.InkSoft,
                ),
            )
        }
    }
}

private fun formatCollapsedEntry(item: VoiceDialogueItem): String {
    if (item.text.isNotBlank()) return item.text
    val dur = if (item.durationMs > 0L) " (${formatDurationSec(item.durationMs)})" else ""
    return if (item.kind == EntryKind.USER_VOICE) "语音已发送$dur" else "正在回复…"
}

private fun formatDurationSec(durationMs: Long): String {
    val sec = (durationMs / 1000f).coerceAtLeast(0.1f)
    return String.format(Locale.US, "%.1fs", sec)
}
