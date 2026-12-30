package dev.shipkey.app.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import dev.shipkey.app.AppModel
import dev.shipkey.app.Notifications
import dev.shipkey.app.R
import dev.shipkey.app.Screen
import dev.shipkey.app.Tab
import dev.shipkey.kit.ApprovalLink

/** Opens a page in the browser. */
val LocalBrowse = staticCompositionLocalOf<(String) -> Unit> { {} }

/** Opens the camera for a QR code, or the field for a pasted link. */
class Openers(val scan: () -> Unit, val paste: () -> Unit)
val LocalOpeners = staticCompositionLocalOf { Openers({}, {}) }

@Composable
fun Root(model: AppModel) = ShipkeyTheme {
    val scanner = rememberLauncherForActivityResult(ScanContract()) { found -> found.contents?.let(model::open) }
    val prompt = stringResource(R.string.scan_prompt)
    val tabs = rememberSaveableStateHolder()
    var pasting by remember { mutableStateOf(false) }
    val openers = remember(prompt) {
        Openers({ scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setBeepEnabled(false).setOrientationLocked(false).setPrompt(prompt)) }, { pasting = true })
    }
    AskForNotifications(model)
    CompositionLocalProvider(LocalBrowse provides model::browse, LocalOpeners provides openers) {
        Box(Modifier.fillMaxSize().background(Look.background)) {
            val screen = model.screens.lastOrNull()
            // Not under an open screen: a tap beside that screen's buttons would reach the buttons below it.
            if (screen == null) tabs.SaveableStateProvider("tabs") { Tabs(model) }
            // The key makes a link opened over another one a new screen, with nothing of what that one had loaded.
            if (screen != null) key(screen) {
                BackHandler { model.close() }
                Box(Modifier.fillMaxSize().background(Look.background).statusBarsPadding().navigationBarsPadding()) {
                    when (screen) {
                        is Screen.Request -> when (val kind = screen.link.kind) {
                            is ApprovalLink.Kind.Grant -> GrantScreen(model, screen.link, kind.code)
                            is ApprovalLink.Kind.Deploy -> DeployScreen(model, screen.link, kind.id)
                            ApprovalLink.Kind.Pair -> PairScreen(model, screen.link, null)
                            is ApprovalLink.Kind.Setup -> PairScreen(model, screen.link, kind.code)
                        }
                        is Screen.Decided -> RecordScreen(model, screen.id)
                        is Screen.Agents -> AgentsScreen(model, screen.api)
                        Screen.PhoneKey -> PhoneKeyScreen(model)
                    }
                }
            }
        }
        if (model.menuOpen) GatewayMenu(model)
        if (pasting) PasteDialog({ pasting = false }) { pasting = false; model.open(it) }
        model.problem?.let { words ->
            AlertDialog({ model.problem = null }, { TextButton({ model.problem = null }) { Text(stringResource(R.string.ok)) } }, text = { Text(words) })
        }
    }
}

@Composable
private fun Tabs(model: AppModel) = Column(Modifier.fillMaxSize()) {
    Box(Modifier.weight(1f).statusBarsPadding()) {
        when {
            model.tab == Tab.KEYS -> KeysTab(model)
            model.gateway == null -> Welcome(model)
            else -> GatewayChat(model, model.gateway!!)
        }
    }
    NavigationBar(containerColor = Look.surface) {
        NavigationBarItem(model.tab == Tab.GATEWAY, { model.tab = Tab.GATEWAY }, {
            BadgedBox({ if (model.waiting > 0) androidx.compose.material3.Badge { Text("${model.waiting}") } }) { Glyph(R.drawable.ic_shield, 24.dp, if (model.tab == Tab.GATEWAY) Look.green else Look.muted) }
        }, label = { Text(stringResource(R.string.tab_gateway)) })
        NavigationBarItem(model.tab == Tab.KEYS, { model.tab = Tab.KEYS }, {
            Glyph(R.drawable.ic_key, 24.dp, if (model.tab == Tab.KEYS) Look.green else Look.muted)
        }, label = { Text(stringResource(R.string.tab_keys)) })
    }
}

/** Asked for once there is something to be told of: after the first gateway is paired. */
@Composable
private fun AskForNotifications(model: AppModel) {
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { model.cameToFront() }
    val context = androidx.compose.ui.platform.LocalContext.current
    val paired = model.gateways.isNotEmpty()
    LaunchedEffect(paired) {
        if (paired && Build.VERSION.SDK_INT >= 33 && !Notifications.allowed(context)) ask.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
}

@Composable
private fun PasteDialog(close: () -> Unit, open: (String) -> Unit) {
    var text by remember { mutableStateOf("") }
    AlertDialog(
        close, { TextButton({ open(text) }, enabled = text.isNotBlank()) { Text(stringResource(R.string.open)) } },
        dismissButton = { TextButton(close) { Text(stringResource(R.string.cancel)) } },
        title = { Text(stringResource(R.string.paste_title)) },
        text = { OutlinedTextField(text, { text = it }, placeholder = { Text("https://…") }, maxLines = 4) },
    )
}
