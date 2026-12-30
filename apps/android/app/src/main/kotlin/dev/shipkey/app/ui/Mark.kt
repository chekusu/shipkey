package dev.shipkey.app.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.Dp

enum class Signing { STILL, WAITING, DONE, FAILED }

private const val CIRCLE = "M 1024 512 C 1024 794.77 794.77 1024 512 1024 C 229.23 1024 0 794.77 0 512 C 0 229.23 229.23 0 512 0 C 794.77 0 1024 229.23 1024 512 Z"
private const val LOOP = "M 474.687 443.733 C 441.439 349.693 345.276 293.282 246.968 310.149 C 148.659 327.016 76.8 412.255 76.8 512 C 76.8 611.745 148.659 696.983 246.968 713.851 C 345.276 730.718 441.439 674.307 474.687 580.267 L 549.313 580.267 C 582.561 674.307 678.724 730.718 777.032 713.851 C 875.341 696.983 947.2 611.745 947.2 512 C 947.2 412.255 875.341 327.016 777.032 310.149 C 678.724 293.282 582.561 349.693 549.313 443.733 L 474.687 443.733 Z"
private const val KEY = "M 350.398 477.867 L 810.667 477.867 L 810.667 546.133 L 785.067 546.133 L 785.067 597.333 L 716.8 597.333 L 716.8 546.133 L 665.6 546.133 L 665.6 597.333 L 597.333 597.333 L 597.333 546.133 L 350.398 546.133 C 334.548 578.08 298.792 594.913 264.071 586.773 C 229.349 578.633 204.8 547.663 204.8 512 C 204.8 476.337 229.349 445.367 264.071 437.227 C 298.792 429.087 334.548 445.92 350.398 477.867 Z"

/**
 * The shipkey mark: a key passing through a loop cut out of a circle, drawn from its own paths so that the key can
 * probe the loop while a signature is asked for. Turned over and green once the issuer took it.
 */
@Composable
fun SigningMark(size: Dp, phase: Signing = Signing.STILL, modifier: Modifier = Modifier) {
    val paths = remember {
        val body = PathParser().parsePathString("$CIRCLE $LOOP").toPath().apply { fillType = PathFillType.EvenOdd }
        Triple(body, PathParser().parsePathString(LOOP).toPath(), PathParser().parsePathString(KEY).toPath())
    }
    val probe = if (phase == Signing.WAITING) {
        val moving by rememberInfiniteTransition(label = "mark").animateFloat(0f, 1f, infiniteRepeatable(tween(800, easing = LinearEasing), RepeatMode.Reverse), "key")
        moving
    } else 0f
    val color = when (phase) { Signing.DONE -> Look.green; Signing.FAILED -> Look.danger; else -> Look.text }
    Canvas(modifier.size(size)) { draw(paths, color, probe, turned = phase == Signing.DONE) }
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.draw(paths: Triple<Path, Path, Path>, color: Color, probe: Float, turned: Boolean) {
    val (body, loop, key) = paths
    scale(size.minDimension / 1024f, Offset.Zero) {
        drawPath(body, color)
        clipPath(loop) {
            translate(left = -170f * probe + if (turned) 70f else 0f) {
                scale(1f, if (turned) -1f else 1f, Offset(512f, 512f)) { drawPath(key, color) }
            }
        }
    }
}

