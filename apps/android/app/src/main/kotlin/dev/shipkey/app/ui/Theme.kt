package dev.shipkey.app.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.shipkey.app.R

/** Shipkey's look: near-black, one green, monospace where a value is shown. The iOS app's colours. */
object Look {
    val background = Color(0xFF0A0A0A)
    val surface = Color(0xFF151516)
    val bubble = Color(0xFF1C1C1C)
    val raised = Color.White.copy(alpha = 0.07f)
    val line = Color.White.copy(alpha = 0.08f)
    val green = Color(0xFF00FF41)
    val warn = Color(0xFFFFC74D)
    val danger = Color(0xFFFF6B6B)
    val text = Color.White.copy(alpha = 0.92f)
    val muted = Color.White.copy(alpha = 0.6f)

    val title = TextStyle(fontSize = 22.sp, fontWeight = FontWeight.SemiBold, color = text)
    val heading = TextStyle(fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = text)
    val body = TextStyle(fontSize = 16.sp, color = text)
    val strong = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = text)
    val small = TextStyle(fontSize = 13.sp, color = muted)
    val mono = FontFamily.Monospace
}

@Composable
fun ShipkeyTheme(content: @Composable () -> Unit) = MaterialTheme(
    colorScheme = darkColorScheme(
        primary = Look.green, onPrimary = Color.Black, background = Look.background, onBackground = Look.text, surface = Look.surface,
        onSurface = Look.text, onSurfaceVariant = Look.muted, surfaceContainer = Look.surface, surfaceContainerHigh = Look.bubble,
        surfaceContainerLow = Look.surface, secondaryContainer = Look.green.copy(alpha = 0.16f), onSecondaryContainer = Look.green,
        error = Look.danger, outline = Look.line,
    ),
    content = content,
)

@Composable
fun Glyph(@DrawableRes icon: Int, size: Dp = 18.dp, tint: Color = Look.green, label: String? = null, modifier: Modifier = Modifier) =
    Icon(painterResource(icon), label, modifier.size(size), tint)

/** A brand's own shape, tinted with our colours. */
@Composable
fun BrandMark(@DrawableRes icon: Int, size: Dp, tint: Color = Look.green, modifier: Modifier = Modifier) =
    Image(painterResource(icon), null, modifier.size(size), colorFilter = ColorFilter.tint(tint))

/** A round button that is only an icon, 48 dp to touch. */
@Composable
fun RoundButton(@DrawableRes icon: Int, label: String, tint: Color = Look.text, onClick: () -> Unit) =
    Box(Modifier.size(48.dp).clip(CircleShape).clickable(onClickLabel = label, onClick = onClick), Alignment.Center) {
        Box(Modifier.size(40.dp).background(Look.raised, CircleShape).border(1.dp, Look.line, CircleShape), Alignment.Center) { Glyph(icon, 20.dp, tint, label) }
    }

@Composable
fun Card(modifier: Modifier = Modifier, spacing: Dp = 14.dp, content: @Composable ColumnScope.() -> Unit) =
    Column(
        modifier.fillMaxWidth().background(Look.surface, RoundedCornerShape(20.dp)).border(1.dp, Look.line, RoundedCornerShape(20.dp)).padding(16.dp),
        Arrangement.spacedBy(spacing), content = content,
    )

/** A card under a small title. */
@Composable
fun Block(title: String, spacing: Dp = 14.dp, content: @Composable ColumnScope.() -> Unit) =
    Column(Modifier.fillMaxWidth().padding(top = 6.dp), Arrangement.spacedBy(8.dp)) {
        Text(title, Modifier.padding(horizontal = 6.dp), style = Look.small.copy(fontWeight = FontWeight.SemiBold))
        Card(spacing = spacing, content = content)
    }

@Composable
fun Rule() = HorizontalDivider(color = Look.line)

/** A label and its value on one line. Nothing is drawn for a value that is not there. */
@Composable
fun Field(label: String, value: String?, mono: Boolean = false, link: String? = null) {
    if (value.isNullOrEmpty()) return
    val browse = LocalBrowse.current
    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(16.dp)) {
        Text(label, style = Look.body.copy(fontSize = 14.sp, color = Look.muted))
        Text(
            value,
            Modifier.weight(1f).then(if (link != null) Modifier.clickable { browse(link) } else Modifier),
            style = Look.body.copy(fontSize = 14.sp, color = if (link != null) Look.green else Look.text, fontFamily = if (mono) Look.mono else null),
            textAlign = TextAlign.End,
        )
    }
}

@Composable
fun Badge(text: String, color: Color = Look.green) =
    Text(text, Modifier.background(color.copy(alpha = 0.13f), CircleShape).padding(horizontal = 9.dp, vertical = 4.dp),
        style = Look.small.copy(color = color, fontWeight = FontWeight.SemiBold))

@Composable
fun NoticeCard(text: String, color: Color = Look.danger, @DrawableRes icon: Int = R.drawable.ic_warning) =
    Row(
        Modifier.fillMaxWidth().background(color.copy(alpha = 0.1f), RoundedCornerShape(16.dp)).padding(16.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically,
    ) {
        Glyph(icon, 22.dp, color)
        Text(text, Modifier.weight(1f), style = Look.body.copy(fontSize = 15.sp))
    }

/** An icon and its words. */
@Composable
fun Labelled(@DrawableRes icon: Int, text: String, color: Color = Look.muted, size: Int = 13, weight: FontWeight? = null) =
    Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
        Glyph(icon, (size + 3).dp, color)
        Text(text, style = TextStyle(fontSize = size.sp, color = color, fontWeight = weight), maxLines = 2, overflow = TextOverflow.Ellipsis)
    }

/** A name that is read exactly: a commit, a branch. */
@Composable
fun Chip(text: String) = Text(
    text, Modifier.background(Look.raised, RoundedCornerShape(7.dp)).padding(horizontal = 8.dp, vertical = 5.dp),
    style = TextStyle(fontSize = 12.sp, color = Look.text, fontFamily = Look.mono), maxLines = 1, overflow = TextOverflow.Ellipsis,
)

@Composable
fun BigButton(
    text: String, modifier: Modifier = Modifier, @DrawableRes icon: Int? = null, color: Color = Look.green, filled: Boolean = true,
    enabled: Boolean = true, onClick: () -> Unit,
) = Button(
    onClick, modifier.heightIn(min = 54.dp), enabled, RoundedCornerShape(27.dp),
    ButtonDefaults.buttonColors(
        containerColor = if (filled) color else Look.bubble, contentColor = if (filled) Color.Black else color,
        disabledContainerColor = if (filled) color.copy(alpha = 0.3f) else Look.bubble, disabledContentColor = if (filled) Color.Black.copy(alpha = 0.6f) else color.copy(alpha = 0.4f),
    ),
    border = if (filled) null else BorderStroke(1.dp, Look.line),
) { ButtonWords(text, icon, 17) }

/** The short capsule on a card in the chat: 48 dp to touch. */
@Composable
fun SmallButton(text: String, @DrawableRes icon: Int? = null, filled: Boolean = false, color: Color = Look.text, enabled: Boolean = true, onClick: () -> Unit) = Button(
    onClick, Modifier.heightIn(min = 40.dp), enabled, CircleShape,
    ButtonDefaults.buttonColors(
        containerColor = if (filled) Look.green else Look.raised, contentColor = if (filled) Color.Black else color,
        disabledContainerColor = if (filled) Look.green.copy(alpha = 0.3f) else Look.raised, disabledContentColor = if (filled) Color.Black.copy(alpha = 0.6f) else color.copy(alpha = 0.4f),
    ),
    contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp, vertical = 8.dp),
) { ButtonWords(text, icon, 15) }

@Composable
private fun RowScope.ButtonWords(text: String, @DrawableRes icon: Int?, size: Int) {
    if (icon != null) {
        Icon(painterResource(icon), null, Modifier.size((size + 3).dp))
        Spacer(Modifier.width(6.dp))
    }
    Text(text, fontSize = size.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
}

@Composable
fun Quote(text: String) = SelectionContainer {
    Text("“$text”", Modifier.fillMaxWidth().background(Look.raised, RoundedCornerShape(16.dp)).padding(horizontal = 16.dp, vertical = 12.dp), style = Look.body)
}

/** The gateway a request came from: on screen where it is not one of this phone's, because the link chose it. */
@Composable
fun IssuerHeader(name: String?, host: String, known: Boolean) =
    Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Glyph(if (known) R.drawable.ic_shield else R.drawable.ic_warning, 24.dp, if (known) Look.green else Look.warn)
        Column(Modifier.weight(1f)) {
            if (name != null) Text(name, style = Look.strong)
            Text(host, style = Look.small.copy(fontFamily = Look.mono))
        }
        if (!known) Badge(stringResource(R.string.first_time), Look.warn)
    }
