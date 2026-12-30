package dev.shipkey.app.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.Image
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.shipkey.app.R
import dev.shipkey.app.money
import dev.shipkey.kit.Manifest
import dev.shipkey.kit.RequestSummary

/** An agent, as the name of its environment says: our own naming puts the agent first (claude-…, codex-…). */
enum class AgentKind(@DrawableRes val icon: Int, val title: String?) {
    CLAUDE(R.drawable.brand_agent_claude, "Claude"),
    CODEX(R.drawable.brand_agent_codex, "Codex"),
    GEMINI(R.drawable.brand_agent_gemini, "Gemini"),
    OTHER(R.drawable.ic_terminal, null);

    companion object {
        fun of(name: String): AgentKind = name.lowercase().let {
            when {
                it.startsWith("claude") -> CLAUDE
                it.startsWith("codex") || it.startsWith("openai") -> CODEX
                it.startsWith("gemini") -> GEMINI
                else -> OTHER
            }
        }
    }
}

@Composable
fun AgentAvatar(name: String, size: Dp = 36.dp, deploy: Boolean = false) {
    val kind = AgentKind.of(name)
    val plain = deploy || kind == AgentKind.OTHER
    Box(Modifier.size(size).background(Color(0xFF141414), CircleShape).border(1.dp, Look.line, CircleShape), Alignment.Center) {
        BrandMark(if (deploy) R.drawable.ic_box else kind.icon, size * if (plain) 0.55f else 0.62f, if (plain) Look.muted else Look.green)
    }
}

/** One thing a grant gives, as an icon and a word. [exact] is a name that must be read exactly (a key). */
data class Permission(@DrawableRes val icon: Int, val label: String, val exact: String? = null, val write: Boolean = false)

object Permissions {
    fun of(group: Manifest.Group): List<Permission> = group.items.map { item ->
        when (group.kind) {
            Manifest.GroupKind.GATEWAY -> provider(item)
            Manifest.GroupKind.CLOUDFLARE -> cloudflare(item)
            Manifest.GroupKind.TAILSCALE -> Permission(R.drawable.brand_tailscale, item.removePrefix("tag:"))
            Manifest.GroupKind.JWT -> if ("npm" in item) Permission(R.drawable.brand_npm, "npm", item) else Permission(R.drawable.ic_seal, item.substringBefore('.'), item)
            // "profile@3 +@2 · env": the name under the icon, the versions and scope in full where there is room.
            Manifest.GroupKind.SEAL -> Permission(R.drawable.ic_lock, item.substringBefore('@'), item)
            Manifest.GroupKind.READS -> Permission(R.drawable.ic_key, item.substringBefore('_').let { if (it.length > 9) it.take(8) + "…" else it }, item)
        }
    }

    fun all(manifest: Manifest?): List<Permission> = manifest?.groups.orEmpty().flatMap(::of)

    private val providers = mapOf(
        "openai" to Permission(R.drawable.brand_provider_openai, "OpenAI"), "anthropic" to Permission(R.drawable.brand_provider_anthropic, "Anthropic"),
        "gemini" to Permission(R.drawable.brand_provider_gemini, "Gemini"), "deepseek" to Permission(R.drawable.brand_provider_deepseek, "DeepSeek"),
        "xai" to Permission(R.drawable.brand_provider_xai, "xAI"), "openrouter" to Permission(R.drawable.brand_provider_openrouter, "OpenRouter"),
        "ark" to Permission(R.drawable.brand_provider_ark, "Ark"), "elevenlabs" to Permission(R.drawable.brand_provider_elevenlabs, "ElevenLabs"),
        "fish" to Permission(R.drawable.brand_provider_fish, "Fish"), "asc-read" to Permission(R.drawable.brand_appstore, "App Store"),
    )

    fun provider(id: String): Permission = providers[id] ?: when {
        id == "fal" || id.startsWith("fal-") -> Permission(R.drawable.brand_provider_fal, "fal")
        id.startsWith("runpod") -> Permission(R.drawable.ic_chip, "RunPod")
        id.startsWith("browser") -> Permission(R.drawable.ic_globe, "Browser")
        else -> Permission(R.drawable.ic_sparkle, id)
    }

    /** "Workers Scripts Write", "D1 Write", "Zone DNS Edit": the product is the icon, the verb is the pen. */
    fun cloudflare(permission: String): Permission {
        val lower = permission.lowercase()
        val write = lower.endsWith("write") || lower.endsWith("edit") || lower.endsWith("editor")
        val (icon, label) = when {
            "r2" in lower -> R.drawable.ic_storage to "R2"
            "kv" in lower -> R.drawable.ic_table to "KV"
            "d1" in lower -> R.drawable.ic_database to "D1"
            "pages" in lower -> R.drawable.brand_cf_pages to "Pages"
            "dns" in lower -> R.drawable.ic_globe to "DNS"
            "workers" in lower -> R.drawable.brand_cf_workers to "Workers"
            else -> R.drawable.brand_cf_cloudflare to permission.removeSuffix(" Read").removeSuffix(" Write").removeSuffix(" Edit")
        }
        return Permission(icon, label, permission, write)
    }
}

/** How each group of what a grant gives is headed. */
@Composable
fun Manifest.Group.heading(): Pair<Int, String> = when (kind) {
    Manifest.GroupKind.GATEWAY -> R.drawable.ic_sparkle to stringResource(R.string.group_gateway)
    Manifest.GroupKind.JWT -> R.drawable.ic_seal to stringResource(R.string.group_jwt)
    Manifest.GroupKind.CLOUDFLARE -> R.drawable.ic_cloud to listOfNotNull("Cloudflare", detail).joinToString(" · ")
    Manifest.GroupKind.TAILSCALE -> R.drawable.ic_network to "Tailscale"
    Manifest.GroupKind.SEAL -> R.drawable.ic_lock to stringResource(R.string.group_seal)
    Manifest.GroupKind.READS -> R.drawable.ic_key to listOfNotNull(stringResource(R.string.group_reads), detail).joinToString(" · ")
}

/** Permissions as tiles, wrapped like words. A pen in the corner says one may write. [exact]: full names under them. */
@Composable
fun PermissionTiles(items: List<Permission>, size: Dp = 32.dp, exact: Boolean = false) =
    FlowRow(Modifier.fillMaxWidth(), Arrangement.spacedBy(6.dp), Arrangement.spacedBy(8.dp)) {
        val writes = stringResource(R.string.may_write)
        for (item in items) Column(
            Modifier.width(if (exact) 96.dp else 58.dp).semantics(mergeDescendants = true) { contentDescription = (item.exact ?: item.label) + if (item.write) ", $writes" else "" },
            Arrangement.spacedBy(4.dp), Alignment.CenterHorizontally,
        ) {
            Box {
                Box(Modifier.size(size).background(Color(0xFF0D0D0D), RoundedCornerShape(size * 0.3f)).border(1.dp, Color.White.copy(alpha = 0.12f), RoundedCornerShape(size * 0.3f)), Alignment.Center) {
                    BrandMark(item.icon, size * 0.52f)
                }
                if (item.write) Box(Modifier.align(Alignment.BottomEnd).offset(3.dp, 3.dp).size(size * 0.42f).background(Look.warn, CircleShape), Alignment.Center) {
                    Image(painterResource(R.drawable.ic_edit), null, Modifier.size(size * 0.26f), colorFilter = ColorFilter.tint(Color.Black))
                }
            }
            Text(
                if (exact) item.exact ?: item.label else item.label,
                style = TextStyle(fontSize = 11.sp, color = Look.text, fontFamily = if (exact && item.exact != null) Look.mono else null, textAlign = TextAlign.Center),
                maxLines = if (exact) 3 else 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }

/** "OpenAI, Workers and 2 more": what a request asks for, in a line. */
@Composable
fun summary(permissions: List<Permission>): String {
    val names = permissions.map { it.label }.distinct()
    return when {
        names.isEmpty() -> stringResource(R.string.asks_for_credentials)
        names.size <= 3 -> names.joinToString(", ")
        else -> stringResource(R.string.and_more, names.take(2).joinToString(", "), names.size - 2)
    }
}

/** A capability's tier: green reads only, yellow writes within a limit, red cannot be undone. */
@Composable
fun TierDot(tier: String) {
    val label = stringResource(when (tier) { "green" -> R.string.risk_low; "yellow" -> R.string.risk_medium; else -> R.string.risk_high })
    Box(Modifier.size(9.dp).background(when (tier) { "green" -> Look.green; "yellow" -> Look.warn; else -> Look.danger }, CircleShape).semantics { contentDescription = label })
}

/**
 * What a request costs and where, before anything else about it: the amount large, the services it names, and whose
 * word the amount is. An amount nobody gave is said as loudly as one that was.
 */
@Composable
fun SpendCard(spending: RequestSummary.Spending, large: Boolean = false) = SpendCard(
    spending.usd?.let { stringResource(R.string.up_to, money(it)) },
    spending.expectedUsd?.let { stringResource(R.string.expects, money(it)) },
    spending.services.map(Permissions::provider).distinctBy { it.label },
    stringResource(if (spending.source == RequestSummary.Source.DECLARED) R.string.spend_declared else R.string.spend_from_reason), large,
)

@Composable
fun SpendCard(amount: String?, expected: String?, places: List<Permission>, basis: String, large: Boolean = false) = Column(
    Modifier.fillMaxWidth().background(Look.warn.copy(alpha = 0.1f), RoundedCornerShape(if (large) 16.dp else 12.dp)).padding(if (large) 16.dp else 12.dp),
    Arrangement.spacedBy(6.dp),
) {
    if (amount != null) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        Text(amount, style = TextStyle(fontSize = if (large) 28.sp else 20.sp, fontWeight = FontWeight.Bold, color = Look.warn))
        if (expected != null) Text(expected, style = Look.small)
    } else Labelled(R.drawable.ic_warning, stringResource(R.string.no_amount), Look.danger, if (large) 19 else 15, FontWeight.Bold)
    if (places.isEmpty()) Labelled(R.drawable.ic_help, stringResource(R.string.no_service), Look.warn)
    else FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        for (place in places) Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
            BrandMark(place.icon, 16.dp)
            Text(place.label, style = Look.strong.copy(fontSize = 14.sp))
        }
    }
    if (amount != null) Text(basis, style = Look.small.copy(fontSize = 12.sp))
}
