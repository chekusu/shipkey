package dev.shipkey.app.ui

import android.content.Intent
import android.provider.Settings
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.shipkey.app.AppModel
import dev.shipkey.app.FeedItem
import dev.shipkey.app.Gateway
import dev.shipkey.app.R
import dev.shipkey.app.Screen
import dev.shipkey.app.ago
import dev.shipkey.app.money
import dev.shipkey.kit.ApprovalLink
import dev.shipkey.kit.Decision
import dev.shipkey.kit.GrantRequest
import dev.shipkey.kit.ProductRequest
import dev.shipkey.kit.RequestSummary
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.launch

/**
 * The gateway as a group chat: the agents that hold credentials from it are its members, each saying what it asks for
 * and what was decided before. Nobody talks here: there is no agent behind the chat, only requests and decisions.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GatewayChat(model: AppModel, gateway: Gateway) = Column(Modifier.fillMaxSize()) {
    val scope = rememberCoroutineScope()
    val items = model.feed(gateway.api)
    val list = rememberLazyListState()
    ChatHeader(model, gateway)
    // The newest is at the bottom, and in view when the chat opens and when something arrives.
    val last = items.lastOrNull()?.id
    var seen by rememberSaveable(gateway.api) { mutableStateOf<String?>(null) }
    LaunchedEffect(gateway.api, last) { if (last != seen) { seen = last; list.scrollToItem(items.size) } }
    LaunchedEffect(model.focused, last) {
        val at = items.indexOfFirst { it.id == model.focused }
        if (at >= 0) { list.animateScrollToItem(at); model.focused = null }
    }
    PullToRefreshBox(model.refreshing, { scope.launch { model.refresh() } }, Modifier.weight(1f)) {
        LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (items.isEmpty()) item { if (gateway.api in model.inboxes || gateway.api in model.problems) Quiet() else Loading() }
            itemsIndexed(items, { _, item -> item.id }) { index, item ->
                if (index == 0 || day(items[index - 1].at) != day(item.at)) Day(item.at)
                when (item) {
                    is FeedItem.Done -> DoneMessage(model, item)
                    is FeedItem.Grant -> GrantMessage(model, gateway, item)
                    is FeedItem.Deploy -> DeployMessage(model, gateway, item)
                    is FeedItem.Product -> ProductMessage(model, gateway, item)
                }
            }
            item { Footer(model, gateway) }
        }
    }
}

@Composable
private fun ChatHeader(model: AppModel, gateway: Gateway) {
    val openers = LocalOpeners.current
    val waiting = model.waiting(gateway.api)
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).clip(RoundedCornerShape(16.dp)).clickable(onClickLabel = stringResource(R.string.gateways)) { model.menuOpen = true }.padding(8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            SigningMark(38.dp)
            Column {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(gateway.name, Modifier.weight(1f, fill = false), style = Look.heading, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Glyph(R.drawable.ic_down, 18.dp, Look.muted)
                }
                if (waiting > 0) Text(stringResource(R.string.waiting_for_you, waiting), style = Look.small.copy(color = Look.warn, fontWeight = FontWeight.SemiBold))
                else Text(gateway.host, style = Look.small.copy(fontFamily = Look.mono), maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        RoundButton(R.drawable.ic_link, stringResource(R.string.paste_title)) { openers.paste() }
        RoundButton(R.drawable.ic_scan, stringResource(R.string.scan), Look.green) { openers.scan() }
    }
}

private fun day(time: Instant) = time.atZone(ZoneId.systemDefault()).toLocalDate()

@Composable
private fun Day(time: Instant) {
    val words = if (DateUtils.isToday(time.toEpochMilli()) || day(time).plusDays(1) == day(Instant.now()))
        DateUtils.getRelativeTimeSpanString(time.toEpochMilli(), System.currentTimeMillis(), DateUtils.DAY_IN_MILLIS).toString()
    else DateUtils.formatDateTime(LocalContext.current, time.toEpochMilli(), DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH)
    Text(words, Modifier.fillMaxWidth().padding(bottom = 14.dp), style = Look.small.copy(textAlign = TextAlign.Center))
}

@Composable
private fun Quiet() = Column(Modifier.fillMaxWidth().padding(top = 120.dp, start = 24.dp, end = 24.dp), Arrangement.spacedBy(6.dp), Alignment.CenterHorizontally) {
    Text(stringResource(R.string.nothing_yet), style = Look.heading)
    Text(stringResource(R.string.nothing_yet_detail), style = Look.small.copy(textAlign = TextAlign.Center))
}

/** What went wrong at the last look, or why no notification comes, when none does. */
@Composable
private fun Footer(model: AppModel, gateway: Gateway) {
    val context = LocalContext.current
    val problem = model.problems[gateway.api]
    if (problem != null) NoticeCard(problem, Look.warn)
    else if (!model.notificationsAllowed) Text(
        stringResource(R.string.notifications_off),
        Modifier.fillMaxWidth().clickable { context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)) }.padding(12.dp),
        style = Look.small.copy(textAlign = TextAlign.Center, color = Look.warn),
    )
    else if (gateway.api in model.inboxes && model.inboxes[gateway.api]?.pushFcm != true) Text(stringResource(R.string.notifications_slow), Modifier.fillMaxWidth().padding(12.dp), style = Look.small.copy(textAlign = TextAlign.Center))
}

/** An agent's message: its face, its name, and a card under it. */
@Composable
private fun Message(who: String, session: String? = null, deploy: Boolean = false, open: (() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val shape = RoundedCornerShape(4.dp, 18.dp, 18.dp, 18.dp)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        AgentAvatar(who, deploy = deploy)
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(listOfNotNull(who, session?.let { "#$it" }).joinToString("  "), Modifier.padding(start = 4.dp), style = Look.small.copy(fontFamily = Look.mono), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Column(
                Modifier.widthIn(max = 340.dp).fillMaxWidth().clip(shape).background(Look.bubble).border(1.dp, Look.line, shape)
                    .then(if (open != null) Modifier.clickable(onClick = open) else Modifier).padding(14.dp),
                Arrangement.spacedBy(10.dp), content = content,
            )
        }
    }
}

@Composable
private fun Eyebrow(text: String, color: androidx.compose.ui.graphics.Color = Look.muted) = Text(text, style = Look.small.copy(fontSize = 12.sp, color = color))

/** What a request comes down to, in the order it is judged: the task, what it costs and where, then what it gives. */
@Composable
private fun Glance(summary: RequestSummary, request: GrantRequest?) {
    val permissions = Permissions.all(request?.manifest)
    val capability = request?.capability
    val purpose = summary.purpose
    Text(purpose ?: stringResource(R.string.no_reason), style = Look.strong.copy(color = if (purpose == null) Look.warn else Look.text), maxLines = 4, overflow = TextOverflow.Ellipsis)
    summary.spending?.let { SpendCard(it) }
    // A paid capability opens every paid route there is; the ones this task uses are above, the rest on the whole request.
    if (summary.spending != null && capability != null) return
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        capability?.tier?.let { TierDot(it) }
        Text(capability?.summary ?: summary(permissions), style = Look.small, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    if (permissions.isNotEmpty()) PermissionTiles(permissions.distinctBy { it.label to it.write }.take(8))
}

@Composable
private fun DeployGlance(repository: String, commit: String, branch: String?, permissions: List<Permission>) {
    Text(stringResource(R.string.deploy_of, repository), style = Look.strong)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) { Chip(commit); branch?.let { Chip(it) } }
    if (permissions.isNotEmpty()) PermissionTiles(permissions.distinctBy { it.label to it.write })
}

@Composable
private fun ProductGlance(request: ProductRequest) {
    Text(request.product, style = Look.strong)
    ProductPlan(request)
}

/** What a product request's plan holds: why, the price it pays, where the token goes, and what else it sets up. */
@Composable
fun ProductPlan(request: ProductRequest) {
    request.note?.takeIf { it.isNotBlank() }?.let { Text(it, style = Look.body.copy(fontSize = 14.sp)) }
    val price = request.domain?.total?.toDoubleOrNull()
    if (price != null) SpendCard(money(price, request.domain?.currency ?: "USD"), null, listOf(Permission(R.drawable.ic_globe, request.domain?.name.orEmpty())), stringResource(R.string.paid_on_approval))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        request.worker?.let { Chip(listOfNotNull(it, request.secretName).joinToString(" → ")) }
        request.providers?.takeIf { it.isNotEmpty() }?.let { Chip(it.joinToString(", ")) }
        request.days?.let { Chip(stringResource(R.string.days, it)) }
        request.audience?.let { Chip(it) }
        (request.apple?.name ?: request.apple?.bundleId)?.let { Chip("iOS · $it") }
        if (price == null) request.domain?.name?.let { Chip(listOfNotNull(it, request.domain?.total).joinToString(" · ")) }
        request.email?.name?.let { Chip("✉ $it") }
        request.other.forEach { Chip(it) }
    }
}

@Composable
private fun DoneMessage(model: AppModel, item: FeedItem.Done) {
    val record = item.record
    val summary = record.grant?.summary
    Message(item.who, summary?.session, record.deploy != null, { model.show(Screen.Decided(record.id)) }) {
        when {
            summary != null -> Glance(summary, record.grant)
            record.deploy != null -> DeployGlance(record.deploy.repository, record.deploy.sha.take(7), record.deploy.ref.removePrefix("refs/heads/"), record.deploy.cloudflare.orEmpty().flatMap { it.permissions.map(Permissions::cloudflare) })
            record.product != null -> ProductGlance(record.product)
        }
        val (icon, words, color) = ending(record)
        Labelled(icon, words, color, weight = FontWeight.SemiBold)
    }
}

@Composable
private fun GrantMessage(model: AppModel, gateway: Gateway, item: FeedItem.Grant) {
    val grant = item.grant
    val request = model.grants[grant.id]
    val member = model.isMember(gateway.api)
    // The list is read again after a confirmation and the request is not, so the list says whether it was confirmed.
    val approval = request?.approval?.let { it.copy(person = it.person ?: grant.person, confirmedBy = grant.confirmedBy ?: it.confirmedBy, confirmedAt = grant.confirmedAt ?: it.confirmedAt) }
    val link = model.link(gateway, ApprovalLink.Kind.Grant(grant.code))
    val decider = rememberDecider(model, link.url)
    val yes = yes(approval, member, decider.needsOwner)
    val time = ago(item.at)
    val summary = request?.summary ?: grant.summary
    Message(item.who, summary.session, open = { model.show(link) }) {
        if (yes == null) Eyebrow(stringResource(R.string.waiting_owner, time))
        else Eyebrow(stringResource(if (yes == Decision.CONFIRM) R.string.waiting_confirm else R.string.waiting_you, time), Look.warn)
        Glance(summary, request)
        approval?.let { ApprovalStep(it, member) }
        Decide(decider, yes, request?.manifestCurrent == true) { decision ->
            // A new environment's approval answers with its key, once: that is shown on the whole request.
            if (decision == Decision.APPROVE && (request?.anonymous == true || request?.enrolled == true)) model.show(link)
            else if (request != null) decider.run(decision) { model.decide(request, decision, link, grant.code) }
            else model.show(link)
        }
    }
}

@Composable
private fun DeployMessage(model: AppModel, gateway: Gateway, item: FeedItem.Deploy) {
    val deploy = item.deploy
    val link = model.link(gateway, ApprovalLink.Kind.Deploy(deploy.id))
    val decider = rememberDecider(model, link.url)
    val whole = model.deploys[deploy.id]
    Message(item.who, deploy = true, open = { model.show(link) }) {
        Eyebrow(stringResource(R.string.waiting_you, ago(item.at)), Look.warn)
        DeployGlance(deploy.repository, deploy.sha.take(7), deploy.ref?.removePrefix("refs/heads/"), whole?.cloudflare.orEmpty().flatMap { it.permissions.map(Permissions::cloudflare) })
        Decide(decider, Decision.APPROVE, whole?.ruleCurrent != false) { decision -> decider.run(decision) { model.decide(deploy.id, decision, link) } }
    }
}

@Composable
private fun ProductMessage(model: AppModel, gateway: Gateway, item: FeedItem.Product) {
    val page = item.waiting.approveUrl?.takeIf { it.startsWith("${gateway.origin}/") }
    val decider = rememberDecider(model, page)
    val whole = item.waiting.request.isWholeHere
    Message(item.who) {
        Eyebrow(stringResource(R.string.product_request) + " · " + ago(item.at), Look.warn)
        ProductGlance(item.waiting.request)
        if (!whole) Text(stringResource(R.string.plan_on_page), style = Look.small)
        Decide(decider, Decision.APPROVE, whole || page != null) { decision -> decider.run(decision) { model.decide(item.waiting, decision, gateway) } }
    }
}

/** Reject and Approve on a card. While the signature is asked for, the mark takes their place and moves. */
@Composable
private fun Decide(decider: Decider, yes: Decision?, canApprove: Boolean, decide: (Decision) -> Unit) = Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    decider.problem?.let { Text(it, style = Look.small.copy(color = Look.danger)) }
    if (decider.busy || decider.phase == Signing.DONE && decider.decision != Decision.CONFIRM) Row(Modifier.padding(vertical = 10.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        val rejected = decider.phase == Signing.DONE && decider.decision == Decision.REJECT
        SigningMark(28.dp, if (rejected) Signing.FAILED else decider.phase)
        Text(stringResource(if (decider.busy) R.string.waiting_for_signature else if (rejected) R.string.rejected else R.string.approved), style = Look.small.copy(fontWeight = FontWeight.SemiBold))
    } else Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SmallButton(stringResource(R.string.reject)) { decide(Decision.REJECT) }
        if (yes != null) SmallButton(stringResource(if (yes == Decision.CONFIRM) R.string.confirm else R.string.approve), R.drawable.ic_fingerprint, filled = true, enabled = canApprove) { decide(yes) }
    }
}
