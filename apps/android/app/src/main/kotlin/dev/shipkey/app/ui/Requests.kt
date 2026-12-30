package dev.shipkey.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.shipkey.app.AppModel
import dev.shipkey.app.R
import dev.shipkey.app.Record
import dev.shipkey.app.SignException
import dev.shipkey.app.ago
import dev.shipkey.app.dayAndClock
import dev.shipkey.kit.ApprovalLink
import dev.shipkey.kit.ApprovalState
import dev.shipkey.kit.Decision
import dev.shipkey.kit.DeployApproval
import dev.shipkey.kit.GrantRequest
import dev.shipkey.kit.IssuerException
import dev.shipkey.kit.Manifest
import dev.shipkey.kit.parseTime
import java.time.Instant
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

/** One decision being signed: what the buttons, the mark and the words under them show. */
class Decider(private val model: AppModel, private val page: String?) {
    var phase by mutableStateOf(Signing.STILL)
        private set
    var decision by mutableStateOf(Decision.APPROVE)
        private set
    var problem by mutableStateOf<String?>(null)
    /** The issuer said so: this signature is a member's, and an owner has to approve. */
    var needsOwner by mutableStateOf(false)
        private set
    val busy get() = phase == Signing.WAITING

    /** Signs and sends. Where this build cannot sign, the issuer's own page opens instead. */
    fun run(decision: Decision, act: suspend () -> Unit) {
        if (busy) return
        this.decision = decision
        problem = null
        phase = Signing.WAITING
        model.scope.launch {
            try {
                act()
                phase = Signing.DONE
            } catch (_: SignException.Cancelled) {
                phase = Signing.STILL
            } catch (_: SignException.NotHere) {
                phase = Signing.STILL
                if (page != null) model.browse(page)
            } catch (err: Exception) {
                if (err is kotlinx.coroutines.CancellationException) throw err
                if (err is IssuerException.Api && err.code == "needs_owner") needsOwner = true
                phase = Signing.FAILED
                problem = model.describe(err)
            }
        }
    }
}

@Composable
fun rememberDecider(model: AppModel, page: String?): Decider = remember(page) { Decider(model, page) }

/** The frame of a screen over the tabs: a bar with the way back, what it is about, and what is pinned to the bottom. */
@Composable
fun Page(model: AppModel, title: String, bottom: (@Composable ColumnScope.() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) = Column(Modifier.fillMaxSize()) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        RoundButton(R.drawable.ic_back, stringResource(R.string.back)) { model.close() }
        Text(title, style = Look.heading)
    }
    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 24.dp), Arrangement.spacedBy(14.dp), content = content)
    if (bottom != null) Column(Modifier.fillMaxWidth().padding(16.dp), Arrangement.spacedBy(10.dp), content = bottom)
}

@Composable
fun Loading() = Box(Modifier.fillMaxWidth().padding(top = 60.dp), Alignment.Center) { CircularProgressIndicator(color = Look.muted) }

@Composable
private fun SigningStage(phase: Signing, words: String) = Column(Modifier.fillMaxWidth().padding(vertical = 28.dp), Arrangement.spacedBy(18.dp), Alignment.CenterHorizontally) {
    SigningMark(96.dp, phase)
    Text(words, style = Look.heading.copy(color = when (phase) { Signing.DONE -> Look.green; Signing.FAILED -> Look.danger; else -> Look.muted }))
}

/** Reject and what this person may say yes with. [yes] null: they have, and an owner is next. */
@Composable
private fun DecisionButtons(yes: Decision?, canApprove: Boolean, decide: (Decision) -> Unit) = Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    BigButton(stringResource(R.string.reject), Modifier.weight(1f), color = Look.danger, filled = false) { decide(Decision.REJECT) }
    if (yes != null) BigButton(stringResource(if (yes == Decision.CONFIRM) R.string.confirm else R.string.approve), Modifier.weight(1f), R.drawable.ic_fingerprint, enabled = canApprove) { decide(yes) }
}

/** Approve; or, for a member whose request an owner has to approve, Confirm; or nothing once they have. */
fun yes(approval: ApprovalState?, member: Boolean, needsOwner: Boolean): Decision? = when {
    needsOwner -> Decision.CONFIRM
    approval == null -> Decision.APPROVE
    else -> approval.yes(member)
}

@Composable
fun GrantScreen(model: AppModel, link: ApprovalLink, code: String) {
    var request by remember { mutableStateOf<GrantRequest?>(null) }
    var done by remember { mutableStateOf<GrantRequest?>(null) }
    var record by remember { mutableStateOf<Record?>(null) }
    val decider = rememberDecider(model, link.url)
    // Read again each time the app comes back: it may have been decided on the issuer's page meanwhile.
    LaunchedEffect(model.returns) {
        if (done != null || decider.busy) return@LaunchedEffect
        try {
            request = model.issuer(link).find(code)
            decider.problem = null
        } catch (err: Exception) {
            if (err is kotlinx.coroutines.CancellationException) throw err
            val decided = (err as? IssuerException.Api)?.code.takeIf { it == "request_already_approved" || it == "request_rejected" }
            val before = request
            if (decided != null && before != null && model.decided(code, link.api) == null)
                model.record(Record.of(before, code, link.api, approved = decided == "request_already_approved", elsewhere = true))
            record = if (decided != null) model.decided(code, link.api) else null
            if (record == null) decider.problem = model.describe(err)
            if (decided != null) request = null
        }
    }
    val open = request.takeIf { done == null }
    val stage = decider.busy || done != null
    Page(model, stringResource(R.string.grant_request), if (open != null && !stage) ({
        DecisionButtons(yes(open.approval, model.isMember(link.api), decider.needsOwner), open.manifestCurrent == true) { decision ->
            decider.run(decision) { done = model.decide(open, decision, link, code) }
        }
    }) else null) {
        if (!model.isKnown(link) && !stage) IssuerHeader(null, link.host, false)
        decider.problem?.let { NoticeCard(it) }
        val answer = done
        when {
            decider.busy -> SigningStage(Signing.WAITING, stringResource(R.string.waiting_for_signature))
            answer != null -> GrantOutcome(answer, decider.decision, link)
            record != null -> RecordDetails(record!!)
            open != null -> GrantDetails(open, code, model.isMember(link.api))
            decider.problem == null -> Loading()
        }
    }
}

@Composable
private fun ColumnScope.GrantOutcome(answer: GrantRequest, decision: Decision, link: ApprovalLink) {
    val granted = answer.isGranted
    SigningStage(if (decision == Decision.REJECT) Signing.FAILED else Signing.DONE, stringResource(when { decision == Decision.CONFIRM -> R.string.confirmed; granted -> R.string.approved; else -> R.string.rejected }))
    Text(when {
        decision == Decision.CONFIRM -> stringResource(R.string.member_confirmed)
        granted -> stringResource(R.string.can_pick_up, answer.env)
        else -> stringResource(R.string.gets_nothing, answer.env)
    }, Modifier.fillMaxWidth(), style = Look.body.copy(color = Look.muted, textAlign = TextAlign.Center))
    val key = answer.envKeyValue ?: return
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    // Shown once: the issuer does not keep it, and neither does the app.
    Block(stringResource(R.string.env_key)) {
        Text(stringResource(R.string.env_key_detail, link.host), style = Look.small)
        SelectionContainer { Text(key, Modifier.fillMaxWidth().background(Look.raised, RoundedCornerShape(12.dp)).padding(12.dp), style = Look.small.copy(color = Look.green, fontFamily = Look.mono)) }
        BigButton(stringResource(if (copied) R.string.copied else R.string.copy), Modifier.fillMaxWidth(), R.drawable.ic_copy, filled = false) { context.copy(key, secret = true); copied = true }
    }
}

/** Who asks, what for, what it costs, then what it would get. The rest is folded away. */
@Composable
fun ColumnScope.GrantDetails(request: GrantRequest, code: String?, member: Boolean, decided: Record? = null) {
    val summary = request.summary
    val kind = AgentKind.of(request.env)
    val standing = stringResource(when { request.enrolled == true -> R.string.agent_enrolled; request.anonymous == true -> R.string.agent_new; else -> R.string.agent_known })
    Who(request.env, kind.title?.let { stringResource(R.string.agent_session, it) + " · " + standing } ?: standing, summary.session,
        warn = request.anonymous == true && decided == null)
    request.title?.takeIf { it.isNotBlank() }?.let { Text(it, style = Look.heading.copy(fontSize = 20.sp)) }
    if (decided != null) Ending(decided)
    val why = request.why?.takeIf { it.isNotBlank() }
    if (why != null) Quote(why) else if (decided == null) Text(stringResource(R.string.no_reason_detail), style = Look.body.copy(color = Look.warn, fontSize = 15.sp))
    summary.spending?.let { SpendCard(it, large = true) }
    if (decided == null) request.approval?.let { ApprovalStep(it, member) }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        request.requestedFrom?.substringBefore(',')?.ifBlank { null }?.let { Labelled(R.drawable.ic_place, it, size = 14) }
        request.manifest?.let { Labelled(R.drawable.ic_clock, stringResource(R.string.hours, it.tokenHours.roundToInt()), size = 14) }
        code?.let { Text(it, style = Look.small.copy(fontSize = 14.sp, fontFamily = Look.mono)) }
    }
    request.capability?.let { capability ->
        Card(spacing = 8.dp) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                capability.tier?.let { TierDot(it) }
                Text(capability.summary, style = Look.heading)
            }
            capability.worst?.takeIf { it.isNotBlank() }?.let { Text(stringResource(R.string.worst_case, it), style = Look.body.copy(fontSize = 14.sp, color = Look.warn)) }
        }
    }
    val manifest = request.manifest
    if (manifest != null) for (group in manifest.groups) Group(group)
    else if (decided == null) Text(stringResource(R.string.no_manifest), style = Look.small)
    Details {
        Field(stringResource(R.string.field_account), request.account, mono = true)
        Field(stringResource(R.string.field_asked_as), request.requestedEnv?.takeIf { it != request.env }, mono = true)
        Field(stringResource(R.string.field_capability), request.capability?.name, mono = true)
        Field(stringResource(R.string.field_profile), request.profile.takeIf { request.capability == null }, mono = true)
        Field(stringResource(R.string.field_note), request.note)
        Field(stringResource(R.string.field_from), request.requestedFrom)
        Field(stringResource(R.string.field_asked), asked(request.createdAt))
        manifest?.let { Field(stringResource(R.string.field_renews), stringResource(R.string.for_days, it.renewDays.roundToInt())) }
    }
    if (decided == null && manifest != null && request.manifestCurrent != true) NoticeCard(stringResource(R.string.manifest_changed), Look.warn)
}

@Composable
private fun Who(name: String, detail: String, session: String?, warn: Boolean = false, deploy: Boolean = false) = Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
    AgentAvatar(name, 56.dp, deploy)
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Text(name, style = Look.title.copy(fontSize = 19.sp, fontFamily = Look.mono))
        Text(detail, style = Look.small.copy(fontSize = 14.sp, color = if (warn) Look.warn else Look.muted))
        if (session != null) Text("# $session", style = Look.small.copy(fontFamily = Look.mono))
    }
}

@Composable
private fun Group(group: Manifest.Group) = Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    val (icon, heading) = group.heading()
    Labelled(icon, heading, size = 14)
    PermissionTiles(Permissions.of(group), 46.dp, exact = true)
}

@Composable
private fun Details(content: @Composable ColumnScope.() -> Unit) {
    var open by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().clickable { open = !open }.padding(vertical = 12.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
        Text(stringResource(R.string.more_details), style = Look.small.copy(fontSize = 14.sp))
        Glyph(if (open) R.drawable.ic_down else R.drawable.ic_next, 18.dp, Look.muted)
    }
    if (open) Card(spacing = 10.dp, content = content)
}

/** Between a member and the owners: who has said yes, and who is next. Nothing where one person decides alone. */
@Composable
fun ApprovalStep(approval: ApprovalState, member: Boolean) {
    val person = approval.person
    when {
        approval.needs == "owner" && (member || person != null) -> Labelled(R.drawable.ic_person, when {
            member -> stringResource(if (approval.confirmed) R.string.member_confirmed else R.string.member_confirm)
            else -> stringResource(if (approval.confirmed) R.string.person_confirmed else R.string.person_not_confirmed, person.orEmpty())
        }, if (approval.confirmed) Look.green else Look.warn)
        !member && person != null -> Labelled(R.drawable.ic_person, person)
    }
}

@Composable
fun asked(time: String?): String? {
    val context = LocalContext.current
    return parseTime(time)?.let { ago(it) + " · " + context.dayAndClock(it) }
}

@Composable
fun DeployScreen(model: AppModel, link: ApprovalLink, id: String) {
    var deploy by remember { mutableStateOf<DeployApproval?>(null) }
    val decider = rememberDecider(model, link.url)
    LaunchedEffect(model.returns) {
        if (decider.busy) return@LaunchedEffect
        try {
            val was = deploy
            val now = model.issuer(link).deploy(id)
            deploy = now
            if (was?.isPending == true && !now.isPending && model.records.none { it.id == id }) model.record(Record.of(now, link.api, elsewhere = true))
        } catch (err: Exception) {
            if (err is kotlinx.coroutines.CancellationException) throw err
            if (deploy == null) decider.problem = model.describe(err)
        }
    }
    val now = deploy
    Page(model, stringResource(R.string.deploy_approval), if (now?.isPending == true && !decider.busy) ({
        DecisionButtons(Decision.APPROVE, now.ruleCurrent == true) { decision -> decider.run(decision) { deploy = model.decide(id, decision, link) } }
    }) else null) {
        if (!model.isKnown(link)) IssuerHeader(null, link.host, false)
        decider.problem?.let { NoticeCard(it) }
        when {
            decider.busy -> SigningStage(Signing.WAITING, stringResource(R.string.waiting_for_signature))
            now != null -> {
                if (decider.phase == Signing.DONE) SigningStage(if (now.isApproved) Signing.DONE else Signing.FAILED, stringResource(if (now.isApproved) R.string.approved else R.string.rejected))
                DeployDetails(now)
            }
            decider.problem == null -> Loading()
        }
    }
}

@Composable
private fun ColumnScope.DeployDetails(deploy: DeployApproval, decided: Record? = null) {
    val (state, color) = when (deploy.status) {
        "pending" -> R.string.state_waiting to Look.warn
        "approved" -> R.string.approved to Look.green
        "used" -> R.string.deployed to Look.green
        "rejected" -> R.string.rejected to Look.danger
        else -> R.string.lapsed to Look.muted
    }
    Who(deploy.rule, deploy.repository, null, deploy = true)
    if (decided != null) Ending(decided) else Badge(stringResource(state), color)
    Card(spacing = 12.dp) {
        Field(stringResource(R.string.field_repository), deploy.repository, mono = true)
        Field(stringResource(R.string.field_branch), deploy.ref.removePrefix("refs/heads/"), mono = true)
        Field(stringResource(R.string.field_commit), deploy.sha.take(12), mono = true, link = deploy.commitUrl)
        val compare = deploy.compareUrl
        if (compare != null) Field(stringResource(R.string.field_changes), stringResource(R.string.compare_with, deploy.previousSha!!.take(7)), link = compare)
        else Field(stringResource(R.string.field_changes), stringResource(R.string.first_deploy))
        Field(stringResource(R.string.field_workflow), deploy.workflow, mono = true)
        Field(stringResource(R.string.field_run), deploy.runId, mono = true, link = deploy.runUrl)
        Field(stringResource(R.string.field_started_by), deploy.actor)
        Field(stringResource(R.string.field_asked), asked(deploy.createdAt))
    }
    Block(stringResource(R.string.token_may)) {
        val policies = deploy.cloudflare
        if (policies == null) Text(stringResource(R.string.rule_changed), style = Look.small)
        else for (policy in policies) {
            Labelled(R.drawable.ic_cloud, "Cloudflare · ${policy.scopeText}", size = 14)
            PermissionTiles(policy.permissions.map(Permissions::cloudflare), 42.dp, exact = true)
        }
        deploy.minutes?.let { Labelled(R.drawable.ic_clock, stringResource(R.string.token_lasts, it.roundToInt())) }
    }
    if (deploy.isPending && deploy.ruleCurrent != true) NoticeCard(stringResource(R.string.rule_changed_detail), Look.warn)
}

@Composable
fun RecordScreen(model: AppModel, id: String) {
    val record = model.records.firstOrNull { it.id == id }
    Page(model, stringResource(R.string.decision)) { if (record != null) RecordDetails(record) }
}

/** A decision read again: the same as when it was asked, without the buttons. */
@Composable
private fun ColumnScope.RecordDetails(record: Record) {
    record.grant?.let { GrantDetails(it, record.code, false, record) }
    record.deploy?.let { DeployDetails(it, record) }
    record.product?.let {
        Who(it.requestedBy ?: it.product, stringResource(R.string.product_request), null)
        Ending(record)
        ProductPlan(it)
    }
    record.failure?.takeIf { it.isNotBlank() }?.let { NoticeCard(it) }
}

/** How it ended, by whom and when. */
@Composable
fun ending(record: Record): Triple<Int, String, androidx.compose.ui.graphics.Color> {
    val time = LocalContext.current.dayAndClock(Instant.ofEpochMilli(record.at))
    val by = record.by
    val words = when {
        record.lapsed -> stringResource(R.string.ended_lapsed, time)
        record.failure != null -> stringResource(R.string.ended_failed, time)
        by != null -> stringResource(if (record.approved) R.string.ended_by_approved else R.string.ended_by_rejected, by, time)
        record.elsewhere -> stringResource(if (record.approved) R.string.ended_page_approved else R.string.ended_page_rejected, time)
        else -> stringResource(if (record.approved) R.string.ended_you_approved else R.string.ended_you_rejected, time)
    }
    return when {
        record.lapsed -> Triple(R.drawable.ic_clock, words, Look.muted)
        record.failure != null -> Triple(R.drawable.ic_warning, words, Look.danger)
        record.approved -> Triple(R.drawable.ic_check_circle, words, Look.green)
        else -> Triple(R.drawable.ic_cancel, words, Look.danger)
    }
}

@Composable
private fun Ending(record: Record) {
    val (icon, words, color) = ending(record)
    Box(Modifier.background(color.copy(alpha = 0.12f), RoundedCornerShape(16.dp)).padding(horizontal = 12.dp, vertical = 8.dp)) { Labelled(icon, words, color, 14, FontWeight.SemiBold) }
}

fun android.content.Context.copy(text: String, secret: Boolean = false) {
    val clip = android.content.ClipData.newPlainText("Shipkey", text)
    // Android 13 and later do not show it in the clipboard's preview.
    if (secret) clip.description.extras = android.os.PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
    getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(clip)
}
