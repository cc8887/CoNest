package com.conest.voiceterminal

import android.graphics.RenderEffect
import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.conest.voiceterminal.VoiceSessionController.OrbState
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin

internal object CyberPalette {
    val VoidBg = Color(0xff030708)
    val PanelBg = Color(0xff050d0f)
    val PanelHeaderBg = Color(0xff081518)
    val BorderDim = Color(0xff143236)
    val BorderMid = Color(0xff1e4b50)

    val PhosphorMint = Color(0xff34f5c5)
    val HoloCyan = Color(0xff22d3ee)
    val ElectricSky = Color(0xff7dd3fc)
    val CyberAmber = Color(0xffffbe55)
    val PairingGold = Color(0xffffd88a)
    val AlertCoral = Color(0xffff6b81)
    val MutedSlate = Color(0xff5b706d)

    val InkBright = Color(0xffeaf7f4)
    val InkSoft = Color(0xff9ec2bc)
    val InkDim = Color(0xff587a75)

    fun accentFor(state: OrbState): Color = when (state) {
        OrbState.LISTENING -> PhosphorMint
        OrbState.SPEAKING -> HoloCyan
        OrbState.THINKING, OrbState.CONNECTING -> CyberAmber
        OrbState.PAIRING -> PairingGold
        OrbState.ERROR -> AlertCoral
        OrbState.MUTED -> MutedSlate
        OrbState.IDLE, OrbState.TURN_COMPLETE -> Color(0xff2dd4bf)
    }

    fun secondaryFor(state: OrbState): Color = when (state) {
        OrbState.LISTENING -> HoloCyan
        OrbState.SPEAKING -> ElectricSky
        OrbState.THINKING, OrbState.CONNECTING, OrbState.PAIRING -> Color(0xffff9238)
        OrbState.ERROR -> Color(0xfff43f5e)
        OrbState.MUTED -> Color(0xff3e4d4b)
        OrbState.IDLE, OrbState.TURN_COMPLETE -> PhosphorMint
    }
}

private const val CRT_BARREL_AGSL = """
uniform shader content;
uniform float2 resolution;

half4 main(float2 fragCoord) {
    float2 uv = fragCoord / max(resolution, float2(1.0, 1.0));
    float2 centered = uv * 2.0 - 1.0;
    float r2 = dot(centered, centered);
    // Vintage convex vacuum-tube barrel curvature
    float2 warped = centered * (1.0 + 0.085 * r2);
    float2 sampleUv = warped * 0.5 + 0.5;
    if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) {
        return half4(0.0, 0.0, 0.0, 0.0);
    }
    float2 pos = sampleUv * resolution;
    // Subtle radial RGB electron-beam chromatic aberration near curved edges
    float2 chroma = centered * (0.0028 * r2) * resolution;
    half r = content.eval(pos + chroma).r;
    half g = content.eval(pos).g;
    half b = content.eval(pos - chroma).b;
    half a = content.eval(pos).a;
    return half4(r, g, b, a);
}
"""

@RequiresApi(33)
private fun buildCrtBarrelEffect(width: Int, height: Int): androidx.compose.ui.graphics.RenderEffect {
    val shader = RuntimeShader(CRT_BARREL_AGSL)
    shader.setFloatUniform("resolution", width.toFloat(), height.toFloat())
    return RenderEffect.createRuntimeShaderEffect(shader, "content").asComposeRenderEffect()
}

/**
 * Applies genuine GPU CRT barrel distortion & edge RGB chromatic aberration on Android 13+ (API 33+).
 * Older Android versions still receive the curved CRT bezel, bowed scanlines, sweep beam, and vignette from `PixelCrtOverlay`.
 */
internal fun Modifier.crtBarrelDistortion(): Modifier = composed {
    if (Build.VERSION.SDK_INT < 33) return@composed this
    var size by remember { mutableStateOf(IntSize.Zero) }
    val effect = remember(size) {
        if (size.width > 0 && size.height > 0) buildCrtBarrelEffect(size.width, size.height) else null
    }
    this
        .onSizeChanged { size = it }
        .graphicsLayer {
            renderEffect = effect
        }
}

/**
 * Crisp pixel-stepped terminal frame with notched corners and subtle corner rivets.
 */
internal fun Modifier.pixelTerminalFrame(
    fill: Color = CyberPalette.PanelBg,
    border: Color = CyberPalette.BorderMid,
    corner: Color = CyberPalette.PhosphorMint,
    pixelSize: Dp = 2.dp,
): Modifier = this.drawBehind {
    val px = pixelSize.toPx().coerceAtLeast(1f)
    val w = size.width
    val h = size.height
    if (w <= px * 4 || h <= px * 4) return@drawBehind

    drawRect(color = fill, topLeft = Offset(px, px), size = Size(w - px * 2, h - px * 2))

    drawRect(color = border, topLeft = Offset(px * 2, 0f), size = Size(w - px * 4, px))
    drawRect(color = border, topLeft = Offset(px * 2, h - px), size = Size(w - px * 4, px))
    drawRect(color = border, topLeft = Offset(0f, px * 2), size = Size(px, h - px * 4))
    drawRect(color = border, topLeft = Offset(w - px, px * 2), size = Size(px, h - px * 4))

    val arm = px * 3
    drawRect(color = corner, topLeft = Offset(px, px), size = Size(arm, px))
    drawRect(color = corner, topLeft = Offset(px, px), size = Size(px, arm))
    drawRect(color = corner, topLeft = Offset(w - px - arm, px), size = Size(arm, px))
    drawRect(color = corner, topLeft = Offset(w - px * 2, px), size = Size(px, arm))
    drawRect(color = corner, topLeft = Offset(px, h - px * 2), size = Size(arm, px))
    drawRect(color = corner, topLeft = Offset(px, h - px - arm), size = Size(px, arm))
    drawRect(color = corner, topLeft = Offset(w - px - arm, h - px * 2), size = Size(arm, px))
    drawRect(color = corner, topLeft = Offset(w - px * 2, h - px - arm), size = Size(px, arm))
}

private class CrtStaticGeometry(
    val width: Float,
    val height: Float,
    val scanlinesPath: Path,
    val grillePath: Path,
    val tubeOutline: Path,
    val bezelMask: Path,
    val glarePath: Path,
    val lineThickness: Float,
    val rimWidth: Float,
    val glareWidth: Float,
)

private fun buildCrtGeometry(w: Float, h: Float, desktop: Boolean, density: Float): CrtStaticGeometry {
    fun dpPx(dp: Float) = dp * density
    val scanPitch = dpPx(if (desktop) 5f else 3.5f)
    val lineThickness = dpPx(if (desktop) 1.8f else 1.4f)
    val bowMax = dpPx(if (desktop) 10f else 7f)

    val scanlinesPath = Path()
    var y = 0f
    while (y < h) {
        val normY = (y / h) * 2f - 1f
        val bow = -normY * bowMax
        scanlinesPath.moveTo(0f, y)
        scanlinesPath.quadraticTo(w * 0.5f, y + bow, w, y)
        y += scanPitch
    }

    val grillePath = Path()
    val grilleStep = dpPx(if (desktop) 9f else 6f)
    var gx = 0f
    while (gx < w) {
        grillePath.moveTo(gx, 0f)
        grillePath.lineTo(gx, h)
        gx += grilleStep
    }

    val edgeCurve = dpPx(if (desktop) 16f else 11f)
    val cornerInset = dpPx(if (desktop) 26f else 18f)
    val tubeOutline = Path().apply {
        moveTo(cornerInset, edgeCurve * 0.55f)
        quadraticTo(w * 0.5f, -edgeCurve * 0.35f, w - cornerInset, edgeCurve * 0.55f)
        quadraticTo(w - edgeCurve * 0.35f, edgeCurve * 0.55f, w - edgeCurve * 0.55f, cornerInset)
        quadraticTo(w + edgeCurve * 0.35f, h * 0.5f, w - edgeCurve * 0.55f, h - cornerInset)
        quadraticTo(w - edgeCurve * 0.35f, h - edgeCurve * 0.55f, w - cornerInset, h - edgeCurve * 0.55f)
        quadraticTo(w * 0.5f, h + edgeCurve * 0.35f, cornerInset, h - edgeCurve * 0.55f)
        quadraticTo(edgeCurve * 0.35f, h - edgeCurve * 0.55f, edgeCurve * 0.55f, h - cornerInset)
        quadraticTo(-edgeCurve * 0.35f, h * 0.5f, edgeCurve * 0.55f, cornerInset)
        quadraticTo(edgeCurve * 0.35f, edgeCurve * 0.55f, cornerInset, edgeCurve * 0.55f)
        close()
    }

    val bezelMask = Path().apply {
        fillType = androidx.compose.ui.graphics.PathFillType.EvenOdd
        addRect(androidx.compose.ui.geometry.Rect(0f, 0f, w, h))
        addPath(tubeOutline)
    }

    val glarePath = Path().apply {
        moveTo(w * 0.16f, edgeCurve * 1.1f)
        quadraticTo(w * 0.5f, edgeCurve * 0.45f, w * 0.84f, edgeCurve * 1.1f)
    }

    return CrtStaticGeometry(
        width = w,
        height = h,
        scanlinesPath = scanlinesPath,
        grillePath = grillePath,
        tubeOutline = tubeOutline,
        bezelMask = bezelMask,
        glarePath = glarePath,
        lineThickness = lineThickness,
        rimWidth = dpPx(if (desktop) 2.5f else 1.8f),
        glareWidth = dpPx(if (desktop) 2f else 1.5f),
    )
}

/**
 * Full-screen topmost CRT post-processing overlay covering the ENTIRE page (orb, rings, text, settings, and dialogue dock):
 * 1. Heavy bowed/curved raster scanlines across the whole screen (pre-built per viewport size)
 * 2. Prominent rolling CRT phosphor refresh scan beam with trailing glow
 * 3. Subtle vertical RGB phosphor aperture grille
 * 4. Convex vintage vacuum-tube TV dark corner bezel, radial vignette, and curved top glass highlight
 */
@Composable
internal fun PixelCrtOverlay(
    state: OrbState,
    tick: Int,
    desktop: Boolean,
    modifier: Modifier = Modifier,
) {
    val accent = CyberPalette.accentFor(state)
    var cachedGeo by remember { mutableStateOf<CrtStaticGeometry?>(null) }

    Canvas(modifier.fillMaxSize()) {
        val w = size.width
        val h = size.height
        if (w <= 0f || h <= 0f) return@Canvas
        val geo = cachedGeo?.takeIf { it.width == w && it.height == h }
            ?: buildCrtGeometry(w, h, desktop, density).also { cachedGeo = it }
        val px = (if (desktop) 3.dp else 2.dp).toPx()

        // 1. Heavy full-page curved CRT raster scanlines (single batched drawPath call)
        drawPath(
            path = geo.scanlinesPath,
            color = Color.Black.copy(alpha = 0.36f),
            style = Stroke(width = geo.lineThickness),
        )

        // 2. Subtle vertical CRT phosphor aperture grille
        drawPath(
            path = geo.grillePath,
            color = Color.Black.copy(alpha = 0.08f),
            style = Stroke(width = 1f),
        )

        // 3. Prominent full-page rolling CRT phosphor refresh scan bar
        val sweepSpeed = when (state) {
            OrbState.THINKING -> 9.5f
            OrbState.SPEAKING -> 7.0f
            OrbState.LISTENING -> 3.6f
            else -> 4.2f
        }
        val travel = h + 220f
        val beamY = ((tick * sweepSpeed) % travel) - 110f
        val bandHeight = (if (desktop) 76.dp else 56.dp).toPx()
        val bandTop = beamY - bandHeight
        if (beamY > -bandHeight && bandTop < h) {
            drawRect(
                brush = Brush.verticalGradient(
                    colors = listOf(
                        Color.Transparent,
                        accent.copy(alpha = 0.07f),
                        accent.copy(alpha = 0.20f),
                        Color.White.copy(alpha = 0.16f),
                    ),
                    startY = bandTop,
                    endY = beamY,
                ),
                topLeft = Offset(0f, bandTop.coerceAtLeast(0f)),
                size = Size(w, (beamY - bandTop.coerceAtLeast(0f)).coerceAtLeast(0f)),
            )
            val snappedY = floor(beamY / px) * px
            if (snappedY in 0f..h) {
                drawRect(
                    color = accent.copy(alpha = 0.42f),
                    topLeft = Offset(0f, snappedY),
                    size = Size(w, px * 1.2f),
                )
            }
        }

        val secondY = (((tick * sweepSpeed) + travel * 0.5f) % travel) - 110f
        if (secondY in 0f..h) {
            val snapped2 = floor(secondY / px) * px
            drawRect(
                color = accent.copy(alpha = 0.11f),
                topLeft = Offset(0f, snapped2),
                size = Size(w, px),
            )
        }

        // 4. Radial CRT tube vignette
        drawRect(
            brush = Brush.radialGradient(
                colorStops = arrayOf(
                    0.0f to Color.Transparent,
                    0.58f to Color.Transparent,
                    0.82f to Color.Black.copy(alpha = 0.30f),
                    1.0f to Color.Black.copy(alpha = 0.72f),
                ),
                center = Offset(w * 0.5f, h * 0.5f),
                radius = maxOf(w, h) * 0.72f,
            ),
            size = size,
        )

        // 5. Curved vintage vacuum-tube TV housing mask, phosphor rim & top glass highlight
        drawPath(path = geo.bezelMask, color = Color(0xff010304))
        drawPath(
            path = geo.tubeOutline,
            color = accent.copy(alpha = 0.20f),
            style = Stroke(width = geo.rimWidth),
        )
        drawPath(
            path = geo.glarePath,
            color = Color.White.copy(alpha = 0.08f),
            style = Stroke(width = geo.glareWidth, cap = StrokeCap.Round),
        )
    }
}

/**
 * Quantized pixel orbital HUD around the WebGL Dither Orb.
 * Speed hierarchy: THINKING (fastest) > SPEAKING > LISTENING (very slow); IDLE & PAIRING completely stopped.
 */
@Composable
internal fun PixelReactorHud(
    state: OrbState,
    level: Float,
    tick: Int,
    compact: Boolean,
    desktop: Boolean,
    modifier: Modifier = Modifier,
) {
    val primary = CyberPalette.accentFor(state)
    val secondary = CyberPalette.secondaryFor(state)
    val activeEnergy = when (state) {
        OrbState.LISTENING -> level.coerceIn(0f, 1f) * 0.28f
        OrbState.SPEAKING -> level.coerceIn(0f, 1f)
        OrbState.THINKING -> 0.45f + 0.35f * (0.5f - 0.5f * cos(tick * 0.24f))
        OrbState.CONNECTING -> 0.22f + 0.18f * (0.5f - 0.5f * cos(tick * 0.14f))
        else -> 0f
    }

    Canvas(modifier) {
        val px = (if (desktop) 4.dp else 3.dp).toPx().coerceAtLeast(2f)
        fun snapCentered(v: Float, blockSize: Float): Float =
            (v / px).roundToInt() * px - blockSize * 0.5f

        val cx = size.width * 0.5f
        val cy = size.height * 0.5f
        val half = minOf(size.width, size.height) * 0.5f

        // 1. Outer Quantized Pixel Orbital Ring (exact symmetric center around cx, cy)
        val rotSpeed = when (state) {
            OrbState.THINKING -> 0.068f
            OrbState.SPEAKING -> 0.032f
            OrbState.LISTENING -> 0.0027f
            OrbState.CONNECTING -> 0.014f
            OrbState.IDLE, OrbState.PAIRING, OrbState.TURN_COMPLETE, OrbState.MUTED, OrbState.ERROR -> 0f
        }
        val phase = tick * rotSpeed
        val radiusGain = if (state == OrbState.LISTENING) px * 0.4f else px * 1.4f
        val outerRadius = half * 0.89f + activeEnergy * radiusGain
        val outerSteps = if (compact) 44 else 60
        for (i in 0 until outerSteps) {
            val modQuarter = i % (outerSteps / 4)
            if (modQuarter == 0 || modQuarter == 1) continue
            val angle = (i.toFloat() / outerSteps) * (2f * PI.toFloat()) + phase
            val isPacketHead = modQuarter == (outerSteps / 4) - 1 || modQuarter == (outerSteps / 4) - 2
            val dotAlpha = when {
                state == OrbState.MUTED -> 0.22f
                state == OrbState.IDLE || state == OrbState.PAIRING || state == OrbState.TURN_COMPLETE ->
                    if (isPacketHead) 0.52f else if (modQuarter % 2 == 0) 0.30f else 0.14f
                state == OrbState.LISTENING -> if (isPacketHead) 0.62f + activeEnergy * 0.28f else if (modQuarter % 2 == 0) 0.34f + activeEnergy * 0.24f else 0.16f
                isPacketHead -> 0.92f
                modQuarter % 2 == 0 -> 0.50f + activeEnergy * 0.30f
                else -> 0.20f
            }
            val dotColor = if (isPacketHead) secondary else primary
            val dotSize = if (isPacketHead && !compact && (state == OrbState.THINKING || state == OrbState.SPEAKING)) px * 1.35f else px
            val x = snapCentered(cx + cos(angle) * outerRadius, dotSize)
            val y = snapCentered(cy + sin(angle) * outerRadius, dotSize)
            drawRect(dotColor.copy(alpha = dotAlpha.coerceIn(0f, 1f)), Offset(x, y), Size(dotSize, dotSize))
        }

        // 2. Inner Counter-Rotating Pixel Ring + Radial Energy Pulses (quiet & steady when listening, still in idle/pairing)
        val innerRadius = half * 0.78f
        val innerSteps = if (compact) 24 else 32
        val counterPhase = if (state == OrbState.LISTENING) -phase * 0.5f else -phase * 1.35f
        for (i in 0 until innerSteps) {
            val angle = (i.toFloat() / innerSteps) * (2f * PI.toFloat()) + counterPhase
            val wave = 0.5f + 0.5f * sin(tick * 0.22f + i * 1.7f)
            val spikeBlocks = when (state) {
                OrbState.SPEAKING ->
                    ((activeEnergy * (1.1f + wave * 2.4f)).roundToInt()).coerceIn(0, if (compact) 2 else 3)
                OrbState.THINKING -> if (i % 4 == (tick / 2) % 4) 2 else 0
                else -> 0
            }
            for (s in 0..spikeBlocks) {
                val r = innerRadius + s * (px * 1.35f)
                val x = snapCentered(cx + cos(angle) * r, px)
                val y = snapCentered(cy + sin(angle) * r, px)
                val alpha = when {
                    state == OrbState.MUTED -> 0.15f
                    state == OrbState.IDLE || state == OrbState.PAIRING || state == OrbState.TURN_COMPLETE -> 0.22f
                    state == OrbState.LISTENING -> 0.24f + activeEnergy * 0.45f
                    s == 0 -> 0.34f
                    else -> 0.55f + 0.35f * (s.toFloat() / (spikeBlocks + 1))
                }
                val col = if (s >= 2) secondary else primary
                drawRect(
                    col.copy(alpha = alpha.coerceIn(0f, 1f)),
                    Offset(x, y),
                    Size(px, px),
                )
            }
        }
    }
}
