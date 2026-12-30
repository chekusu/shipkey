package dev.shipkey.kit

import java.time.Instant
import java.time.OffsetDateTime
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.elementNames
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonTransformingSerializer

/** The issuer's answers, as packages/issuer in the shipkey repository sends them. Unknown fields are ignored, so a newer issuer still decodes. */
val ShipkeyJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
    encodeDefaults = true
}

/** The issuer writes ISO 8601 with milliseconds. */
fun parseTime(text: String?): Instant? = text?.let { runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull() }

/** GET /.well-known/shipkey.json: what a deployment says about itself. */
@Serializable
data class DeploymentInfo(
    val version: Int,
    val name: String,
    val rpId: String,
    val origin: String,
    val issuer: String? = null,
    val api: String? = null,
    val deployApprovals: Boolean = false,
    val androidApps: List<String> = emptyList(),    // "<application id>:<certificate SHA-256, hex>": the builds that may use its passkeys
    val provisioner: String? = null,                // where its provisioner answers, if it has one
    val demo: Boolean = false,                      // a demo issuer: made-up requests, nothing issued
    val kind: String? = null,                       // "node": a self-hosted node in the owner's tailnet
    val pushRelay: String? = null,
) {
    val isNode: Boolean get() = kind == "node"
}

@Serializable
data class CloudflarePolicy(
    val scope: String,
    val bucket: String? = null,
    val permissions: List<String> = emptyList(),
    val workers: List<String>? = null,
    val resources: Map<String, JsonElement>? = null,
) {
    /** "account", "r2-bucket <name>", "worker <ids>": the words the approval page uses. */
    val scopeText: String
        get() {
            if (scope == "worker" && workers != null) return "worker " + workers.joinToString(", ") { it.take(8) }
            val named = resources.orEmpty().keys.sorted().joinToString(", ", transform = ::shortResource)
            if (scope == "custom" && named.isNotEmpty()) return named
            return listOfNotNull(scope, bucket, named.ifEmpty { null }).joinToString(" ")
        }

    companion object {
        private val kinds = listOf(
            Triple("com.cloudflare.api.account.zone.", "zone", "all zones"),
            Triple("com.cloudflare.api.account.", "account", "all accounts"),
            Triple("com.cloudflare.api.user.", "user", "all users"),
        )

        /** com.cloudflare.api.account.<id> reads "account <8>", an R2 bucket "bucket <name>"; a "*" for the id reads "all". */
        fun shortResource(resource: String): String {
            for ((prefix, one, all) in kinds) {
                if (!resource.startsWith(prefix)) continue
                val id = resource.removePrefix(prefix)
                if (id == "*") return all
                if ('.' in id) break
                return "$one ${id.take(8)}"
            }
            if (resource.startsWith("com.cloudflare.edge.r2.bucket.")) return "bucket " + resource.substringAfterLast('_')
            return if (resource.length > 24) resource.take(12) + "…" + resource.takeLast(8) else resource
        }
    }
}

@Serializable
data class Manifest(
    val tokenHours: Double = 0.0,
    val renewDays: Double = 0.0,
    val read: Read? = null,
    val cloudflare: List<CloudflarePolicy>? = null,
    val tailscale: Tailscale? = null,
    val jwt: Jwt? = null,
    val gateway: Gateway? = null,
    val seal: Seal? = null,
) {
    @Serializable data class Read(val keys: Map<String, List<String>> = emptyMap())
    @Serializable data class Tailscale(val tags: List<String> = emptyList())
    @Serializable data class Jwt(val audiences: List<String> = emptyList())
    @Serializable data class Gateway(val providers: List<String> = emptyList())
    @Serializable data class Seal(val names: List<String>? = null, val keys: List<Key>? = null) {
        @Serializable data class Key(val name: String, val version: Int, val scope: String = "", val previous: List<Previous>? = null)
        @Serializable data class Previous(val version: Int)
    }

    enum class GroupKind { GATEWAY, JWT, CLOUDFLARE, TAILSCALE, SEAL, READS }

    /** What the grant gives, one group per kind of credential. `detail`: the Cloudflare scope, or the service whose keys are read. */
    data class Group(val kind: GroupKind, val detail: String?, val items: List<String>)

    /** In the approval page's order. */
    val groups: List<Group>
        get() = buildList {
            gateway?.let { add(Group(GroupKind.GATEWAY, null, it.providers)) }
            jwt?.let { add(Group(GroupKind.JWT, null, it.audiences)) }
            cloudflare?.forEach { add(Group(GroupKind.CLOUDFLARE, it.scopeText, it.permissions)) }
            tailscale?.let { add(Group(GroupKind.TAILSCALE, null, it.tags)) }
            seal?.let { seal ->
                // name@version, the versions still opened next to it, and whether each environment has its own.
                val keys = seal.keys.orEmpty().map { key ->
                    "${key.name}@${key.version}" + key.previous.orEmpty().joinToString("") { " +@${it.version}" } + if (key.scope == "env") " · env" else ""
                }
                add(Group(GroupKind.SEAL, null, seal.names.orEmpty() + keys))
            }
            read?.keys?.toSortedMap()?.forEach { (service, keys) -> add(Group(GroupKind.READS, service, keys)) }
        }
}

/** What a request says it will spend, when the agent gave it as fields. Nothing holds the agent to it. */
@Serializable
data class DeclaredSpend(val limitUsd: Double? = null, val estimateUsd: Double? = null, val services: List<String>? = null)

/** A capability in the manifest's words: what approving does, the worst that can happen, and its tier (green, yellow, red). */
@Serializable
data class CapabilityInfo(
    val name: String,
    val description: String? = null,
    val effect: String? = null,
    val worst: String? = null,
    val tier: String? = null,
) {
    val summary: String get() = listOf(effect, description).firstNotNullOfOrNull { it?.trim()?.ifEmpty { null } } ?: name
}

/** A request for a grant, as POST {api}/approvals/find and the approve and reject endpoints answer. */
@Serializable
data class GrantRequest(
    val id: String,
    val env: String,
    val profile: String? = null,
    val enrolled: Boolean? = null,
    val anonymous: Boolean? = null,
    val requestedEnv: String? = null,
    val status: String,
    val note: String? = null,
    val why: String? = null,
    val account: String? = null,
    val title: String? = null,
    val spend: DeclaredSpend? = null,
    val requestedFrom: String? = null,
    val createdAt: String? = null,
    val expiresAt: String? = null,
    val manifest: Manifest? = null,
    val manifestCurrent: Boolean? = null,
    val capability: CapabilityInfo? = null,
    val approval: ApprovalState? = null,
    /** Present once, in the answer to the approval that enrolled a new environment: the environment's own key. */
    val envKeyValue: String? = null,
) {
    val isGranted: Boolean get() = status == "approved" || status == "issued"
    val summary: RequestSummary
        get() = RequestSummary.of(title, why, note, capability?.name, manifest?.gateway != null, spend)
}

/** Where a request stands between a member and the owners (the issuer's README, "Several people"). */
@Serializable
data class ApprovalState(
    val person: String? = null,
    val needs: String? = null,          // "member": its own person is enough. "owner": an owner has to approve
    val confirmedBy: String? = null,
    val confirmedAt: String? = null,
) {
    val confirmed: Boolean get() = confirmedAt != null || confirmedBy != null

    /** What this phone's person may say yes with, or null when they have. The issuer decides either way: this only chooses the button. */
    fun yes(member: Boolean): Decision? = when {
        !member || needs != "owner" -> Decision.APPROVE
        confirmed -> null
        else -> Decision.CONFIRM
    }
}

enum class Decision(val path: String) { APPROVE("approve"), REJECT("reject"), CONFIRM("confirm") }

/** A deploy waiting for a yes, as POST {api}/ci/approvals/<id> answers. */
@Serializable
data class DeployApproval(
    val id: String,
    val status: String,
    val rule: String,
    val ruleCurrent: Boolean? = null,
    val repository: String,
    val ref: String,
    val sha: String,
    val previousSha: String? = null,
    val workflow: String? = null,
    val runId: String? = null,
    val actor: String? = null,
    val createdAt: String? = null,
    val expiresAt: String? = null,
    val minutes: Double? = null,
    val cloudflare: List<CloudflarePolicy>? = null,
) {
    val isPending: Boolean get() = status == "pending"
    val isApproved: Boolean get() = status == "approved" || status == "used"

    // Links go to github.com only, built from the repository and commit GitHub's OIDC token named.
    private val page: String? get() = repository.takeIf { Regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$").matches(it) }?.let { "https://github.com/$it" }
    private fun hex(text: String?) = text?.takeIf { Regex("^[0-9a-f]{7,64}$").matches(it) }

    val commitUrl: String? get() = page?.let { page -> hex(sha)?.let { "$page/commit/$it" } }
    /** Two dots: the deployed tree against the asked one, so a rollback shows what it removes. */
    val compareUrl: String? get() = page?.let { page -> hex(sha)?.let { now -> hex(previousSha)?.let { "$page/compare/$it..$now" } } }
    val runUrl: String? get() = page?.let { page -> runId?.takeIf { Regex("^[0-9]+$").matches(it) }?.let { "$page/actions/runs/$it" } }
}

/** What to sign: the answer of an ".../options" endpoint. */
@Serializable
data class AssertionOptions(val publicKey: PublicKey, val demo: Boolean = false) {
    @Serializable
    data class PublicKey(
        val challenge: String,
        val rpId: String,
        val timeout: Double? = null,
        val userVerification: String? = null,
        val allowCredentials: List<Credential> = emptyList(),
    )
    @Serializable data class Credential(val type: String = "public-key", val id: String, val transports: List<String>? = null)
}

/** A passkey's answer, in the shape the approval page posts. */
@Serializable
data class AssertionCredential(val id: String, val rawId: String, val type: String = "public-key", val response: Response) {
    @Serializable data class Response(val clientDataJSON: String, val authenticatorData: String, val signature: String)

    constructor(credentialId: ByteArray, clientData: ByteArray, authenticatorData: ByteArray, signature: ByteArray) : this(
        Base64Url.encode(credentialId), Base64Url.encode(credentialId), "public-key",
        Response(Base64Url.encode(clientData), Base64Url.encode(authenticatorData), Base64Url.encode(signature)),
    )
}

@Serializable
data class DeviceInfo(
    val id: String,
    val name: String = "",
    val pairedBy: String? = null,
    val createdAt: String? = null,
    val lastSeenAt: String? = null,
    val push: Boolean? = null,
    val current: Boolean? = null,
)

@Serializable
data class InboxGrant(
    val id: String,
    val env: String,
    val note: String? = null,
    val why: String? = null,
    val account: String? = null,
    val title: String? = null,
    val spend: DeclaredSpend? = null,
    val code: String,
    val profile: String? = null,
    val enrolled: Boolean? = null,
    val requestedFrom: String? = null,
    val createdAt: String? = null,
    val person: String? = null,         // the member whose environment asks
    val confirmedBy: String? = null,    // the member confirmed it: it waits for an owner
    val confirmedAt: String? = null,
) {
    val confirmed: Boolean get() = confirmedAt != null || confirmedBy != null
    /** Before the whole request is read: what the list itself says. A capability's profile is "cap:<name>". */
    val summary: RequestSummary
        get() = RequestSummary.of(title, why, note, profile?.takeIf { it.startsWith("cap:") }?.removePrefix("cap:"), false, spend)
}

@Serializable
data class InboxDeploy(
    val id: String,
    val rule: String,
    val repository: String,
    val ref: String? = null,
    val sha: String,
    val workflow: String? = null,
    val runId: String? = null,
    val actor: String? = null,
    val createdAt: String? = null,
    val expiresAt: String? = null,
)

/** How a member's request ended, whoever decided: an owner decides on their own phone, so the member's would not know. */
@Serializable
data class DecidedGrant(
    val id: String,
    val env: String,
    val note: String? = null,
    val why: String? = null,
    val account: String? = null,
    val title: String? = null,
    val spend: DeclaredSpend? = null,
    val profile: String? = null,
    val capability: CapabilityInfo? = null,
    val requestedFrom: String? = null,
    val createdAt: String? = null,
    val outcome: String,                // "approved", "rejected", or "lapsed": nobody answered in time
    val decidedBy: String? = null,
    val decidedAt: String? = null,
) {
    val approved: Boolean get() = outcome == "approved"
    val lapsed: Boolean get() = outcome == "lapsed"
    val decider: String? get() = decidedBy?.takeIf { !lapsed && it.isNotEmpty() }?.let(::approverName)
}

/** Whose passkey it was, by the name the issuer has for it. */
fun approverName(approver: String): String = approver.removePrefix("passkey:")

/** What waits for the owner at one issuer, as a paired device sees it. */
@Serializable
data class Inbox(
    val device: DeviceInfo,
    val pushConfigured: Boolean? = null,
    val pushFcm: Boolean? = null,       // whether this issuer can push to an Android phone
    val pushRelay: String? = null,
    val grants: List<InboxGrant> = emptyList(),
    val deploys: List<InboxDeploy> = emptyList(),
    val devices: List<DeviceInfo> = emptyList(),
    val role: String? = null,           // "owner" or "member", from an issuer with members
    val person: String? = null,
    val decided: List<DecidedGrant>? = null,
) {
    val isMember: Boolean get() = role == "member"
    /** What a member confirmed waits for an owner, not for them. */
    fun waitsForMe(grant: InboxGrant): Boolean = !(isMember && grant.confirmed)
    val waiting: Int get() = grants.count(::waitsForMe) + deploys.size
}

@Serializable data class GrantList(val grants: List<GrantRequest> = emptyList())

/** A product token request on the provisioner: one plan the owner approves with a passkey. */
@Serializable
data class ProductRequest(
    val id: String,
    val status: String,
    val product: String,
    val worker: String? = null,
    val secretName: String? = null,
    val providers: List<String>? = null,
    val days: Int? = null,
    val audience: String? = null,
    val note: String? = null,
    val requestedBy: String? = null,
    val createdAt: String? = null,
    val expiresAt: String? = null,
    val decidedAt: String? = null,
    val decidedBy: String? = null,
    val error: String? = null,
    val apple: Apple? = null,
    val domain: Domain? = null,
    val email: Email? = null,
    /** The parts of the plan this app has no words for (backend, deploy, and any a newer provisioner adds), by name. */
    val other: List<String> = emptyList(),
) {
    /**
     * Whether the app shows everything an approval would do: only for a plan that is a token and nothing more. The other
     * blocks are shown in short (an iOS app, a domain, email) or not at all, so those are approved on the provisioner's page.
     */
    val isWholeHere: Boolean get() = apple == null && domain == null && email == null && other.isEmpty()

    /** Reads a request and notes which of its fields the app does not know, instead of dropping them unseen. */
    internal object Reader : JsonTransformingSerializer<ProductRequest>(serializer()) {
        private val known = serializer().descriptor.elementNames.toSet() - "other"

        override fun transformDeserialize(element: JsonElement): JsonElement {
            val request = element as? JsonObject ?: return element
            val other = request.filter { (name, value) -> name !in known && value !is JsonNull }.keys
            return JsonObject(request + ("other" to JsonArray(other.map(::JsonPrimitive))))
        }
    }

    @Serializable data class Apple(val bundleId: String? = null, val name: String? = null)
    @Serializable data class Domain(val name: String? = null, val total: String? = null, val currency: String? = null)
    @Serializable data class Email(val name: String? = null, val domain: String? = null)

    /** "failed" was approved, but could not be carried out. */
    enum class Outcome { APPROVED, FAILED, REJECTED, LAPSED }

    /** How it ended, or null while it waits. The provisioner marks what nobody answered only at its next scheduled run. */
    fun outcome(now: Instant = Instant.now()): Outcome? = when (status) {
        "approved" -> Outcome.APPROVED
        "failed" -> Outcome.FAILED
        "rejected" -> Outcome.REJECTED
        "lapsed" -> Outcome.LAPSED
        "pending" -> parseTime(expiresAt)?.takeIf { !it.isAfter(now) }?.let { Outcome.LAPSED }
        else -> null
    }
}

@Serializable data class WaitingProductRequest(val code: String, val approveUrl: String? = null, @Serializable(with = ProductRequest.Reader::class) val request: ProductRequest)
@Serializable data class ProductRequests(val requests: List<WaitingProductRequest> = emptyList())
@Serializable data class ProductRequestAnswer(val request: ProductRequest)
