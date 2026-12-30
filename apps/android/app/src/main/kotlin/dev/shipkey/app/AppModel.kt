package dev.shipkey.app

import android.app.Application
import android.content.Context
import android.net.Uri
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import dev.shipkey.kit.ApprovalLink
import dev.shipkey.kit.AssertionCredential
import dev.shipkey.kit.AssertionOptions
import dev.shipkey.kit.Decision
import dev.shipkey.kit.DeployApproval
import dev.shipkey.kit.DeploymentInfo
import dev.shipkey.kit.DeviceClient
import dev.shipkey.kit.GrantRequest
import dev.shipkey.kit.HttpsTransport
import dev.shipkey.kit.Inbox
import dev.shipkey.kit.InboxGrant
import dev.shipkey.kit.IssuerClient
import dev.shipkey.kit.IssuerException
import dev.shipkey.kit.NodeSetupClient
import dev.shipkey.kit.P256Signer
import dev.shipkey.kit.ProductLink
import dev.shipkey.kit.PublicKeys
import dev.shipkey.kit.PushRegistration
import dev.shipkey.kit.ShipkeyJson
import dev.shipkey.kit.Transport
import dev.shipkey.kit.WaitingProductRequest
import dev.shipkey.kit.plainCode
import java.net.URI
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** What is open over the two tabs. */
sealed interface Screen {
    data class Request(val link: ApprovalLink) : Screen
    data class Decided(val id: String) : Screen
    data class Agents(val api: String) : Screen
    data object PhoneKey : Screen
}

enum class Tab { GATEWAY, KEYS }

class AppModel(
    private val app: Application,
    val transport: Transport = HttpsTransport(),
    signer: Signer? = null,
    private val deviceSigner: () -> P256Signer = { PhoneKey.create(PhoneKey.Purpose.DEVICE, app) },
) {
    /** Outlives every screen: a decision that was signed is sent and kept, whatever is on screen by then. */
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val store = app.getSharedPreferences("shipkey", Context.MODE_PRIVATE)
    private val deviceKey by lazy { deviceSigner() }
    val signer: Signer = signer ?: SystemSigner(app, { phoneKey.takeIf { preferPhoneKey } }, BuildConfig.SHIPKEY_DEMO)

    var tab by mutableStateOf(Tab.GATEWAY)
    val screens = mutableStateListOf<Screen>()
    var menuOpen by mutableStateOf(false)
    var problem by mutableStateOf<String?>(null)
    var focused by mutableStateOf<String?>(null)        // a request to bring into view in the chat, then set back
    /** Counts each time the app comes to the front: what may have been decided in the browser is read again. */
    var returns by mutableIntStateOf(0)
        private set

    val gateways = mutableStateListOf<Gateway>()
    val inboxes = mutableStateMapOf<String, Inbox>()                            // by the gateway's api, as the rest
    val products = mutableStateMapOf<String, List<WaitingProductRequest>>()
    val problems = mutableStateMapOf<String, String>()
    val grants = mutableStateMapOf<String, GrantRequest>()                      // a waiting grant's whole request, by its id
    val deploys = mutableStateMapOf<String, DeployApproval>()
    val records = mutableStateListOf<Record>()
    private var chosen by mutableStateOf<String?>(null)
    val gateway: Gateway? get() = gateways.firstOrNull { it.api == chosen } ?: gateways.firstOrNull()

    var phoneKey by mutableStateOf<PhoneKey?>(null)
        private set
    var preferPhoneKey by mutableStateOf(true)
        private set
    var refreshing by mutableStateOf(false)
        private set
    var notificationsAllowed by mutableStateOf(true)
        private set

    private val deployments = mutableMapOf<String, DeploymentInfo>()            // by origin
    private var pushToken: String? = null
    private var refresh: Job? = null
    private val notified = mutableSetOf<String>()

    fun start() {
        gateways += load<List<Gateway>>("gateways").orEmpty()
        records += load<List<Record>>("records").orEmpty()
        notified += load<List<String>>("notified").orEmpty()
        chosen = store.getString("gateway", null)
        preferPhoneKey = store.getBoolean("preferPhoneKey", true)
        phoneKey = runCatching { PhoneKey.load(PhoneKey.Purpose.APPROVER) }.getOrNull()
        notificationsAllowed = Notifications.allowed(app)
        if (gateways.isNotEmpty()) InboxWorker.schedule(app, true)
    }

    private inline fun <reified T> load(name: String): T? =
        store.getString(name, null)?.let { runCatching { ShipkeyJson.decodeFromString<T>(it) }.getOrNull() }

    private inline fun <reified T> save(name: String, value: T) = store.edit { putString(name, ShipkeyJson.encodeToString(value)) }

    // Links

    /** A scanned, pasted, typed or opened link; or a bare check code for the gateway that is shown. */
    fun open(text: String) {
        if (text.startsWith("shipkey:", ignoreCase = true)) {
            // shipkey://open?link=<an approval link>: the link inside is read like any other.
            val inner = runCatching { Uri.parse(text).takeIf { it.host == "open" }?.getQueryParameter("link") }.getOrNull()
            if (inner != null && inner.startsWith("https:", ignoreCase = true)) open(inner) else problem = app.getString(R.string.not_a_link)
            return
        }
        val product = ProductLink.parse(text)
        val link = ApprovalLink.parse(text)
        val code = ApprovalLink.checkCode(text)
        val gateway = gateway
        when {
            product != null -> scope.launch { show(product) }
            link != null -> show(link)
            code != null && gateway != null -> show(link(gateway, ApprovalLink.Kind.Grant(code)))
            else -> problem = app.getString(R.string.not_a_link)
        }
    }

    fun show(link: ApprovalLink) = show(Screen.Request(link))

    fun show(screen: Screen) {
        menuOpen = false
        if (screens.lastOrNull() != screen) screens += screen
    }

    fun close() { screens.removeLastOrNull() }

    /**
     * A product request's link: the chat of the gateway on that host, brought to the request. One this phone cannot
     * find waiting there opens on the provisioner's own page.
     */
    private suspend fun show(link: ProductLink) {
        val gateway = gateways.firstOrNull { it.host.equals(link.host, ignoreCase = true) }
        fun waiting() = gateway?.let { g -> products[g.api]?.firstOrNull { link.matches(it.code) } }
        if (gateway != null && waiting() == null) refresh()
        val found = waiting()
        if (gateway == null || found == null) return browse(link.url)
        choose(gateway)
        screens.clear()
        tab = Tab.GATEWAY
        focused = found.request.id
    }

    fun link(gateway: Gateway, kind: ApprovalLink.Kind) = ApprovalLink(gateway.origin, gateway.api, kind)

    /** The issuer's own page, in the browser: how a decision is signed where this build cannot. */
    fun browse(url: String) = Browser.open(signer.activity ?: app, url)

    /** A tapped notification names a request; the inbox says where it is and what it is. */
    fun openPushed(id: String) {
        scope.launch {
            if (!openWaiting(id)) { refresh(); openWaiting(id) }
        }
    }

    private fun openWaiting(id: String): Boolean {
        for (gateway in gateways) {
            val grant = inboxes[gateway.api]?.grants?.firstOrNull { it.id == id }
            val deploy = inboxes[gateway.api]?.deploys?.firstOrNull { it.id == id }
            val product = products[gateway.api]?.firstOrNull { it.request.id == id }
            choose(if (grant != null || deploy != null || product != null) gateway else continue)
            tab = Tab.GATEWAY
            when {
                grant != null -> show(link(gateway, ApprovalLink.Kind.Grant(grant.code)))
                deploy != null -> show(link(gateway, ApprovalLink.Kind.Deploy(deploy.id)))
                else -> { screens.clear(); focused = id }
            }
            return true
        }
        return false
    }

    // Gateways

    val deviceName: String
        get() = Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME)?.ifBlank { null } ?: android.os.Build.MODEL ?: "Android"

    fun issuer(link: ApprovalLink) = IssuerClient(link.api, transport)
    fun device(api: String) = DeviceClient(api, deviceKey, transport)
    fun fingerprint(): String = PublicKeys.fingerprint(deviceKey.spki)
    fun isKnown(link: ApprovalLink) = gateways.any { it.api == link.api }
    fun isMember(api: String) = inboxes[api]?.isMember == true
    fun isDemo(host: String) = BuildConfig.SHIPKEY_DEMO.isNotEmpty() && host == BuildConfig.SHIPKEY_DEMO

    fun choose(gateway: Gateway) {
        chosen = gateway.api
        store.edit { putString("gateway", gateway.api) }
    }

    suspend fun deployment(origin: String): DeploymentInfo? =
        deployments[origin] ?: IssuerClient.deployment(origin, transport)?.also { deployments[origin] = it }

    fun paired(link: ApprovalLink, deployment: DeploymentInfo?) {
        val gateway = Gateway(deployment?.name ?: link.host, link.host, link.api, link.origin)
        gateways.removeAll { it.api == gateway.api }
        gateways.add(0, gateway)
        save("gateways", gateways.toList())
        choose(gateway)
        InboxWorker.schedule(app, true)
        scope.launch { refresh() }
    }

    private fun unpaired(api: String) {
        gateways.removeAll { it.api == api }
        save("gateways", gateways.toList())
        records.removeAll { it.api == api }
        save("records", records.toList())
        inboxes.remove(api); products.remove(api); problems.remove(api)
        screens.removeAll { it is Screen.Agents && it.api == api }
        if (gateways.isEmpty()) InboxWorker.schedule(app, false)
    }

    /** Tells the issuer this phone no longer wants its list. Answers what went wrong, if anything: it stays paired then. */
    suspend fun disconnect(gateway: Gateway): String? {
        try {
            withContext(Dispatchers.IO) { device(gateway.api).unpair() }
        } catch (err: IssuerException.Api) {
            if (err.code != "device_unauthorized") return describe(err)     // already removed on the issuer's side
        } catch (err: Exception) {
            return describe(err)
        }
        unpaired(gateway.api)
        return null
    }

    // The phone's own key

    fun makePhoneKey() {
        try {
            phoneKey = PhoneKey.create(PhoneKey.Purpose.APPROVER, app)
        } catch (err: Exception) {
            problem = app.getString(R.string.key_not_made)
        }
    }

    fun deletePhoneKey() {
        PhoneKey.delete(PhoneKey.Purpose.APPROVER)
        phoneKey = null
    }

    fun preferPhoneKey(on: Boolean) {
        preferPhoneKey = on
        store.edit { putBoolean("preferPhoneKey", on) }
    }

    /** A self-hosted node's setup link: this phone's own key becomes one of its approvers, then this phone pairs with it. */
    suspend fun setUpNode(link: ApprovalLink, code: String, deployment: DeploymentInfo?) {
        val key = phoneKey ?: PhoneKey.create(PhoneKey.Purpose.APPROVER, app).also { phoneKey = it }
        preferPhoneKey(true)
        NodeSetupClient(link.api, transport).addApprover(code, key.entry(deviceName))
        pair(link, deployment)
    }

    suspend fun pair(link: ApprovalLink, deployment: DeploymentInfo?) {
        val client = device(link.api)
        val name = deviceName
        val credential = signer.sign(client.pairOptions(name), link.origin, deployment)
        client.pair(name, credential)
        paired(link, deployment)
    }

    // Decisions

    suspend fun sign(options: AssertionOptions, link: ApprovalLink): AssertionCredential =
        signer.sign(options, link.origin, runCatching { deployment(link.origin) }.getOrNull())

    suspend fun decide(grant: GrantRequest, decision: Decision, link: ApprovalLink, code: String): GrantRequest {
        val issuer = issuer(link)
        val answer = issuer.decideGrant(grant.id, decision, code, sign(issuer.grantOptions(grant.id, decision, code), link))
        if (answer.status != "pending") record(Record.of(answer, code, link.api))
        scope.launch { refresh() }
        return answer
    }

    suspend fun decide(deploy: String, decision: Decision, link: ApprovalLink): DeployApproval {
        val issuer = issuer(link)
        val answer = issuer.decideDeploy(deploy, decision, sign(issuer.deployOptions(deploy, decision), link))
        if (!answer.isPending) record(Record.of(answer, link.api))
        scope.launch { refresh() }
        return answer
    }

    suspend fun decide(waiting: WaitingProductRequest, decision: Decision, gateway: Gateway) {
        // Nothing is approved here that was not shown here: the provisioner's page shows the whole plan.
        if (decision != Decision.REJECT && !waiting.request.isWholeHere) throw SignException.NotHere()
        val api = provisioner(gateway) ?: throw IssuerException.NotAnIssuer()
        val client = device(api)
        val options = client.productOptions(decision, waiting.code)
        val credential = signer.sign(options, gateway.origin, deployment(gateway.origin))
        val answer = client.decideProduct(decision, waiting.code, credential)
        Record.of(waiting, answer, gateway.api, here = true)?.let(::record)
        scope.launch { refresh() }
    }

    fun record(record: Record) {
        records.removeAll { it.id == record.id }
        records += record
        // A few hundred are kept, by when they were decided: one told of late does not push out a newer one.
        while (records.size > 300) records.remove(records.minBy { it.at })
        save("records", records.toList())
    }

    /** The decision on a grant that a check code belongs to: the newest, if it was asked again. */
    fun decided(code: String, api: String): Record? = records.lastOrNull { it.api == api && it.code?.let(::plainCode) == plainCode(code) }

    // What waits

    fun feed(api: String): List<FeedItem> {
        val inbox = inboxes[api]
        val waiting = inbox?.grants.orEmpty().map { FeedItem.Grant(it) } + inbox?.deploys.orEmpty().map { FeedItem.Deploy(it) } +
            products[api].orEmpty().map { FeedItem.Product(it) }
        val ids = waiting.map { it.id }.toSet()
        return (records.filter { it.api == api && it.id !in ids }.map { FeedItem.Done(it) } + waiting).sortedWith(compareBy({ it.at }, { it.id }))
    }

    fun waiting(api: String): Int = (inboxes[api]?.waiting ?: 0) + (products[api]?.size ?: 0)
    val waiting: Int get() = gateways.sumOf { waiting(it.api) }

    fun cameToFront() {
        returns++
        notificationsAllowed = Notifications.allowed(app)
        scope.launch { refresh() }
    }

    fun tookPushToken(token: String) {
        scope.launch {
            if (pushToken == token) return@launch
            pushToken = token
            refresh()
        }
    }

    /**
     * Reads what waits at every gateway. A caller that arrives while a pass runs waits for it and then runs its own:
     * what it came for may be newer than what that pass read.
     */
    suspend fun refresh() = withContext(Dispatchers.Main.immediate) {
        while (true) (refresh?.takeIf { it.isActive } ?: break).join()
        if (gateways.isEmpty()) return@withContext
        val pass = scope.launch {
            refreshing = true
            try {
                coroutineScope { gateways.toList().forEach { launch { read(it) } } }
                tell()
            } finally {
                refreshing = false
            }
        }
        refresh = pass
        pass.join()
    }

    private suspend fun read(gateway: Gateway) {
        val api = gateway.api
        try {
            val client = device(api)
            val known = inboxes[api]
            var inbox = withContext(Dispatchers.IO) { client.inbox(registration(gateway, known)) }
            if (inbox.pushFcm == true && PushService.configured) {
                if (pushToken == null) PushService.start(app)
                else if (known == null) inbox = withContext(Dispatchers.IO) { client.inbox(registration(gateway, inbox)) }
            }
            details(gateway, inbox)
            if (gateway !in gateways) return        // disconnected while it was asked
            val mine = records.filter { it.api == api }.map { it.id }.toSet()
            inbox.decided.orEmpty().asReversed().filter { it.id !in mine }.forEach { record(Record.of(it, grants[it.id], api)) }
            inboxes[api] = inbox
            problems.remove(api)
        } catch (err: Exception) {
            if (err is kotlinx.coroutines.CancellationException) throw err
            // Removed on the issuer's side: nothing here pretends otherwise.
            if (err is IssuerException.Api && err.code == "device_unauthorized") return unpaired(api)
            problems[api] = describe(err)
            return
        }
        // Product token requests wait at the gateway's provisioner, where it has one.
        try {
            val client = provisioner(gateway)?.let(::device) ?: return
            val waiting = withContext(Dispatchers.IO) { client.productRequests() }.requests
            val now = waiting.map { it.request.id }.toSet()
            // Ones that waited and no longer do, though this phone did not decide them.
            for (gone in products[api].orEmpty().filter { it.request.id !in now && records.none { record -> record.id == it.request.id } }) {
                runCatching { client.productRequest(gone.code) }.getOrNull()?.let { Record.of(gone, it, api, here = false) }?.let(::record)
            }
            if (gateway in gateways) products[api] = waiting
        } catch (err: Exception) {
            if (err is kotlinx.coroutines.CancellationException) throw err
        }
    }

    /** Only for an issuer that names this app: another one has no push for it, and refuses the whole inbox when asked. */
    private suspend fun registration(gateway: Gateway, inbox: Inbox?): PushRegistration? {
        val token = pushToken?.takeIf { inbox?.pushFcm == true } ?: return null
        val named = runCatching { deployment(gateway.origin) }.getOrNull()?.androidApps.orEmpty().any { it.startsWith("${app.packageName}:") }
        return if (named) PushRegistration(token, app.packageName) else null
    }

    /** What the waiting cards show, read before they show; an issuer that takes longer than three seconds does not hold the list back. */
    private suspend fun details(gateway: Gateway, inbox: Inbox) {
        val issuer = IssuerClient(gateway.api, transport)
        val work = scope.launch {
            for (grant in inbox.grants) if (grant.id !in grants) launch { runCatching { issuer.find(grant.code) }.onSuccess { grants[grant.id] = it } }
            for (deploy in inbox.deploys) if (deploy.id !in deploys) launch { runCatching { issuer.deploy(deploy.id) }.onSuccess { deploys[deploy.id] = it } }
        }
        withTimeoutOrNull(3_000) { work.join() }
    }

    /** The gateway's provisioner, where it says it has one on its own host. */
    private suspend fun provisioner(gateway: Gateway): String? =
        deployment(gateway.origin)?.provisioner?.takeIf { address -> runCatching { URI(address) }.getOrNull()?.let { it.scheme == "https" && it.host == gateway.host } == true }?.trimEnd('/')

    /** Notifies of what is new while the app is not in front, once each, and takes back what no longer waits. */
    private fun tell() {
        val waiting = gateways.flatMap { gateway ->
            val inbox = inboxes[gateway.api]
            inbox?.grants.orEmpty().filter { inbox!!.waitsForMe(it) }.map(::notice) +
                inbox?.deploys.orEmpty().map { Notice(it.id, app.getString(R.string.push_deploy_title, it.rule), "${it.repository} · ${it.sha.take(7)}") } +
                products[gateway.api].orEmpty().map { Notice(it.request.id, app.getString(R.string.push_product_title, it.request.product), it.request.note.orEmpty()) }
        }
        val front = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        val fresh = waiting.filter { it.id !in notified }
        if (!front) fresh.forEach { Notifications.show(app, it) }
        val ids = waiting.map { it.id }.toSet()
        // A gateway that did not answer still has what it had: nothing of it is taken back.
        val gone = if (problems.isEmpty()) notified - ids else emptySet()
        gone.forEach { Notifications.clear(app, it) }
        if (fresh.isEmpty() && gone.isEmpty()) return
        notified += fresh.map { it.id }
        notified -= gone
        save("notified", notified.toList())
    }

    private fun notice(grant: InboxGrant): Notice {
        val summary = (grants[grant.id]?.summary ?: grant.summary)
        val cost = summary.spending?.let { spending -> spending.usd?.let { app.getString(R.string.up_to, dollars(it)) } ?: app.getString(R.string.no_amount) }
        return Notice(grant.id, app.getString(R.string.push_grant_title, grant.env), listOfNotNull(cost, summary.purpose ?: app.getString(R.string.no_reason)).joinToString(" · "))
    }

    fun describe(err: Throwable): String = app.describe(err)
}
