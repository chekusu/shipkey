package dev.shipkey.app.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import dev.shipkey.app.AppModel
import dev.shipkey.app.BuildConfig
import dev.shipkey.app.Gateway
import dev.shipkey.app.R
import dev.shipkey.app.Screen
import dev.shipkey.app.SignException
import dev.shipkey.app.entry
import dev.shipkey.kit.ApprovalLink
import dev.shipkey.kit.AssertionCredential
import dev.shipkey.kit.AssertionOptions
import dev.shipkey.kit.DeploymentInfo
import dev.shipkey.kit.GrantRequest
import dev.shipkey.kit.PublicKeys
import dev.shipkey.kit.ShipkeyJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** First use, and the state after the last gateway was disconnected. */
@Composable
fun Welcome(model: AppModel) = Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), Arrangement.spacedBy(14.dp), Alignment.CenterHorizontally) {
    val openers = LocalOpeners.current
    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        SigningMark(32.dp)
        Text("Shipkey", style = Look.title)
    }
    Image(painterResource(R.drawable.welcome_key), null, Modifier.widthIn(max = 280.dp).fillMaxWidth().aspectRatio(1f),
        colorFilter = ColorFilter.lighting(Color.White, Look.background))     // its black becomes the page's
    Text(stringResource(R.string.welcome_title), style = Look.title.copy(fontSize = 38.sp, lineHeight = 44.sp, textAlign = TextAlign.Center))
    Text(stringResource(R.string.welcome_detail), Modifier.widthIn(max = 340.dp).padding(bottom = 12.dp), style = Look.body.copy(color = Look.muted, textAlign = TextAlign.Center))
    val domain = BuildConfig.SHIPKEY_DOMAIN
    if (domain != "issuer.example.com") BigButton(stringResource(R.string.pair_with, domain), Modifier.fillMaxWidth(), R.drawable.ic_link) { model.open("https://$domain/pair") }
    BigButton(stringResource(R.string.scan), Modifier.fillMaxWidth(), R.drawable.ic_scan, filled = domain == "issuer.example.com") { openers.scan() }
    BigButton(stringResource(R.string.paste_title), Modifier.fillMaxWidth(), color = Look.text, filled = false) { openers.paste() }
    if (BuildConfig.SHIPKEY_DEMO.isNotEmpty()) TextButton({ model.open("https://${BuildConfig.SHIPKEY_DEMO}/pair") }) { Text(stringResource(R.string.try_demo)) }
}

/**
 * Pairing this phone with an issuer: the phone makes a key, an approver's signature names it, and from then on the
 * issuer tells this phone what waits. A paired phone approves nothing by itself. With a [setupCode] (a self-hosted
 * node's), this phone's own key becomes one of the node's approvers first.
 */
@Composable
fun PairScreen(model: AppModel, link: ApprovalLink, setupCode: String?) {
    var deployment by remember { mutableStateOf<DeploymentInfo?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var fingerprint by remember { mutableStateOf("") }
    var sentToPage by remember { mutableStateOf(false) }
    val page = remember { runCatching { model.device(link.api).pairPage(model.deviceName) }.getOrNull() }
    val decider = rememberDecider(model, null)
    fun finish() { model.paired(link, deployment); model.close() }
    LaunchedEffect(model.returns) {
        if (!loaded) try {
            fingerprint = withContext(Dispatchers.IO) { model.fingerprint() }
            deployment = model.deployment(link.origin)
            loaded = true
        } catch (err: Exception) {
            if (err is kotlinx.coroutines.CancellationException) throw err
            decider.problem = model.describe(err)
        }
        // Back from the issuer's page: paired if the inbox answers this phone's key.
        else if (sentToPage && runCatching { withContext(Dispatchers.IO) { model.device(link.api).inbox() } }.isSuccess) finish()
    }
    val demo = model.isDemo(link.host)
    val node = setupCode != null
    Page(model, stringResource(if (node) R.string.node_setup else R.string.pairing), {
        BigButton(
            stringResource(when { decider.busy -> R.string.waiting_for_signature; node -> R.string.set_up; demo -> R.string.pair_demo; else -> R.string.pair }),
            Modifier.fillMaxWidth(), R.drawable.ic_fingerprint, enabled = loaded && !decider.busy && (!node || deployment?.isNode == true),
        ) {
            decider.run(dev.shipkey.kit.Decision.APPROVE) {
                try {
                    if (setupCode != null) model.setUpNode(link, setupCode, deployment) else model.pair(link, deployment)
                    model.close()
                } catch (err: SignException.NotHere) {
                    // This build may not use the issuer's passkeys: its own page pairs this key, in the browser.
                    if (page == null) throw err
                    sentToPage = true
                    model.browse(page)
                    throw SignException.Cancelled()
                }
            }
        }
    }) {
        IssuerHeader(deployment?.name, link.host, model.isKnown(link))
        Card {
            Text(stringResource(if (node) R.string.node_title else R.string.pair_title), style = Look.heading)
            Text(stringResource(if (node) R.string.node_detail else R.string.pair_detail), style = Look.small)
            Rule()
            Field(stringResource(R.string.field_name), model.deviceName)
            Field(stringResource(R.string.field_fingerprint), fingerprint, mono = true)
        }
        if (demo) NoticeCard(stringResource(R.string.demo_detail), Look.green, R.drawable.ic_check_circle)
        if (sentToPage) NoticeCard(stringResource(R.string.pair_on_page), Look.warn, R.drawable.ic_browser)
        if (model.isKnown(link)) NoticeCard(stringResource(R.string.already_paired), Look.green, R.drawable.ic_check_circle)
        if (node && loaded && deployment?.isNode != true) NoticeCard(stringResource(R.string.not_a_node))
        decider.problem?.let { NoticeCard(it) }
    }
}

/** The gateways, from the bottom: a tap switches, the icon at the end disconnects. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GatewayMenu(model: AppModel) = ModalBottomSheet({ model.menuOpen = false }, containerColor = Look.surface) {
    val scope = rememberCoroutineScope()
    val openers = LocalOpeners.current
    var disconnecting by remember { mutableStateOf<Gateway?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 12.dp, bottom = 32.dp), Arrangement.spacedBy(6.dp)) {
        Text(stringResource(R.string.gateways), style = Look.title)
        for (gateway in model.gateways) Row(Modifier.fillMaxWidth().clickable { model.choose(gateway); model.menuOpen = false }.padding(vertical = 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            SigningMark(32.dp)
            Column(Modifier.weight(1f)) {
                Text(gateway.name, style = Look.strong)
                Text(gateway.host, style = Look.small.copy(fontFamily = Look.mono))
            }
            if (model.gateways.size > 1 && gateway == model.gateway) Glyph(R.drawable.ic_check_circle, 22.dp, label = stringResource(R.string.shown))
            RoundButton(R.drawable.ic_logout, stringResource(R.string.disconnect_named, gateway.name), Look.danger) { disconnecting = gateway }
        }
        problem?.let { NoticeCard(it) }
        Rule()
        model.gateway?.let { gateway -> MenuRow(R.drawable.ic_agents, stringResource(R.string.agents_title)) { model.show(Screen.Agents(gateway.api)) } }
        MenuRow(R.drawable.ic_add, stringResource(R.string.pair_another)) { model.menuOpen = false; openers.scan() }
    }
    disconnecting?.let { gateway ->
        Ask(stringResource(R.string.disconnect_title), stringResource(R.string.disconnect_detail), stringResource(R.string.disconnect), { disconnecting = null }) {
            scope.launch {
                problem = model.disconnect(gateway)
                if (problem == null && model.gateways.isEmpty()) model.menuOpen = false
            }
        }
    }
}

@Composable
private fun MenuRow(icon: Int, text: String, onClick: () -> Unit) = Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 14.dp), Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
    Glyph(icon, 22.dp)
    Text(text, Modifier.weight(1f), style = Look.body)
    Glyph(R.drawable.ic_next, 20.dp, Look.muted)
}

/** Whether to do what cannot be taken back. */
@Composable
private fun Ask(title: String, detail: String, act: String, close: () -> Unit, run: () -> Unit) = AlertDialog(
    close, { TextButton({ close(); run() }) { Text(act, color = Look.danger) } },
    dismissButton = { TextButton(close) { Text(stringResource(R.string.cancel)) } },
    title = { Text(title) }, text = { Text(detail) },
)

/** The agents (environments) that hold credentials from a gateway. Listing them takes a signature; each can be revoked. */
@Composable
fun AgentsScreen(model: AppModel, api: String) {
    val gateway = model.gateways.firstOrNull { it.api == api } ?: return
    val link = model.link(gateway, ApprovalLink.Kind.Pair)
    val issuer = model.issuer(link)
    var grants by remember { mutableStateOf<List<GrantRequest>?>(null) }
    var revoking by remember { mutableStateOf<GrantRequest?>(null) }
    val decider = rememberDecider(model, "$api/")
    fun signed(options: suspend () -> AssertionOptions, send: suspend (AssertionCredential) -> Unit) =
        decider.run(dev.shipkey.kit.Decision.APPROVE) { send(model.sign(options(), link)) }
    Page(model, stringResource(R.string.agents_title)) {
        IssuerHeader(gateway.name, gateway.host, true)
        decider.problem?.let { NoticeCard(it) }
        Card {
            val live = grants?.filter { it.isGranted }?.groupBy { it.env }?.toSortedMap()
            when {
                live == null -> {
                    Text(stringResource(R.string.agents_detail), style = Look.small)
                    BigButton(stringResource(R.string.show_agents), Modifier.fillMaxWidth(), R.drawable.ic_fingerprint, filled = false, enabled = !decider.busy) { signed(issuer::listOptions) { grants = issuer.list(it).grants } }
                }
                live.isEmpty() -> Text(stringResource(R.string.no_agents), style = Look.small)
                else -> live.entries.forEachIndexed { index, (name, held) ->
                    if (index > 0) Rule()
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        AgentAvatar(name)
                        Column(Modifier.weight(1f)) {
                            Text(name, style = Look.strong.copy(fontFamily = Look.mono))
                            Text(stringResource(R.string.live_grants, held.size), style = Look.small)
                        }
                        SmallButton(stringResource(R.string.revoke), color = Look.danger, enabled = !decider.busy) { revoking = held.first() }
                    }
                }
            }
        }
    }
    revoking?.let { grant ->
        Ask(stringResource(R.string.revoke_title, grant.env), stringResource(R.string.revoke_detail), stringResource(R.string.revoke), { revoking = null }) {
            signed({ issuer.revokeOptions(grant.id) }) { issuer.revoke(grant.id, it); grants = grants?.filter { it.env != grant.env } }
        }
    }
}

@Composable
fun KeysTab(model: AppModel) = Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), Arrangement.spacedBy(14.dp)) {
    Text(stringResource(R.string.tab_keys), style = Look.title)
    Text(stringResource(R.string.keys_detail), style = Look.small)
    KeyRow(R.drawable.ic_fingerprint, stringResource(R.string.phone_key), stringResource(if (model.phoneKey == null) R.string.phone_key_none else R.string.phone_key_made), model.phoneKey != null) { model.show(Screen.PhoneKey) }
    KeyRow(R.drawable.ic_key, stringResource(R.string.passkeys), stringResource(R.string.passkeys_detail), null, null)
}

@Composable
private fun KeyRow(icon: Int, title: String, detail: String, active: Boolean?, onClick: (() -> Unit)?) = Card(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier) {
    Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(46.dp).background(Look.green.copy(alpha = 0.13f), RoundedCornerShape(14.dp)), Alignment.Center) { Glyph(icon, 24.dp) }
        Column(Modifier.weight(1f), Arrangement.spacedBy(3.dp)) {
            Text(title, style = Look.heading)
            Text(detail, style = Look.small)
        }
        if (active == true) Badge(stringResource(R.string.active))
        if (onClick != null) Glyph(R.drawable.ic_next, 20.dp, Look.muted)
    }
}

/**
 * This phone as an approver: a key made in its secure hardware that signs only after a fingerprint, a face or the
 * screen lock. An issuer accepts it once its owner adds the entry below to the issuer's approvers, which is a reviewed
 * change of the issuer's configuration, never something the app can do by itself.
 */
@Composable
fun PhoneKeyScreen(model: AppModel) {
    val key = model.phoneKey
    val context = LocalContext.current
    var deleting by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    Page(model, stringResource(R.string.phone_key)) {
        Card {
            Text(stringResource(R.string.phone_key_detail), style = Look.body.copy(fontSize = 15.sp))
            if (key == null) BigButton(stringResource(R.string.make_key), Modifier.fillMaxWidth(), R.drawable.ic_fingerprint) { model.makePhoneKey() }
        }
        if (key == null) return@Page
        val entry = remember(key) { ShipkeyJson.encodeToString(key.entry(model.deviceName)) }
        Block(stringResource(R.string.add_to_issuer)) {
            Text(stringResource(R.string.add_to_issuer_detail), style = Look.small)
            val image = remember(entry) { qr(entry) }
            Image(image.asImageBitmap(), null, Modifier.align(Alignment.CenterHorizontally).background(Color.White, RoundedCornerShape(14.dp)).padding(8.dp).size(200.dp), filterQuality = FilterQuality.None)
            SelectionContainer { Text(entry, Modifier.fillMaxWidth().background(Look.raised, RoundedCornerShape(12.dp)).padding(12.dp), style = Look.small.copy(color = Look.text, fontFamily = Look.mono, fontSize = 12.sp)) }
            BigButton(stringResource(if (copied) R.string.copied else R.string.copy_entry), Modifier.fillMaxWidth(), R.drawable.ic_copy, filled = false) { context.copy(entry); copied = true }
            Field(stringResource(R.string.field_fingerprint), PublicKeys.fingerprint(key.spki), mono = true)
        }
        Card {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f), Arrangement.spacedBy(3.dp)) {
                    Text(stringResource(R.string.use_key), style = Look.strong)
                    Text(stringResource(R.string.use_key_detail), style = Look.small)
                }
                Switch(model.preferPhoneKey, { model.preferPhoneKey(it) })
            }
        }
        BigButton(stringResource(R.string.delete_key), Modifier.fillMaxWidth(), color = Look.danger, filled = false) { deleting = true }
    }
    if (deleting) Ask(stringResource(R.string.delete_key_title), stringResource(R.string.delete_key_detail), stringResource(R.string.delete), { deleting = false }) { model.deletePhoneKey() }
}

private fun qr(text: String): Bitmap {
    val bits = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0)
    val pixels = IntArray(bits.width * bits.height) { if (bits[it % bits.width, it / bits.width]) android.graphics.Color.BLACK else android.graphics.Color.WHITE }
    return Bitmap.createBitmap(pixels, bits.width, bits.height, Bitmap.Config.ARGB_8888)
}
