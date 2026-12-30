package dev.shipkey.app

import dev.shipkey.kit.approverName
import dev.shipkey.kit.DecidedGrant
import dev.shipkey.kit.DeployApproval
import dev.shipkey.kit.GrantRequest
import dev.shipkey.kit.InboxDeploy
import dev.shipkey.kit.InboxGrant
import dev.shipkey.kit.ProductRequest
import dev.shipkey.kit.WaitingProductRequest
import dev.shipkey.kit.parseTime
import java.time.Instant
import kotlinx.serialization.Serializable

/** An issuer this device is paired with: it may list what waits there and is told when something new does. */
@Serializable
data class Gateway(val name: String, val host: String, val api: String, val origin: String)

/**
 * A decision, kept on this phone for the gateway's chat with the request as the issuer described it, so it can be
 * read again later and without the network.
 */
@Serializable
data class Record(
    val id: String,
    val api: String,                        // the gateway it was at
    val approved: Boolean,
    val at: Long,                           // when it was decided, unix ms
    val code: String? = null,               // a grant's check code
    val elsewhere: Boolean = false,         // not decided in this app: on the issuer's page, or by someone else
    val by: String? = null,                 // who decided, when the issuer said so
    val lapsed: Boolean = false,            // nobody did, in time
    val failure: String? = null,            // approved, but it could not be carried out
    val grant: GrantRequest? = null,
    val deploy: DeployApproval? = null,
    val product: ProductRequest? = null,
) {
    /** When it was asked, which is its place in the chat. */
    val asked: Instant get() = parseTime(grant?.createdAt ?: deploy?.createdAt ?: product?.createdAt) ?: Instant.ofEpochMilli(at)

    companion object {
        fun of(grant: GrantRequest, code: String?, api: String, approved: Boolean = grant.isGranted, elsewhere: Boolean = false) =
            // A new environment's key is shown once and never kept.
            Record(grant.id, api, approved, System.currentTimeMillis(), code, elsewhere, grant = grant.copy(envKeyValue = null))

        fun of(deploy: DeployApproval, api: String, elsewhere: Boolean = false) =
            Record(deploy.id, api, deploy.isApproved, System.currentTimeMillis(), elsewhere = elsewhere, lapsed = deploy.status == "lapsed" || deploy.status == "expired", deploy = deploy)

        /** One an owner decided, or nobody did, as the issuer lists it for a member's phone. */
        fun of(decided: DecidedGrant, read: GrantRequest?, api: String) = Record(
            decided.id, api, decided.approved, parseTime(decided.decidedAt)?.toEpochMilli() ?: System.currentTimeMillis(),
            elsewhere = true, by = decided.decider, lapsed = decided.lapsed,
            grant = read?.copy(envKeyValue = null) ?: GrantRequest(
                id = decided.id, env = decided.env, profile = decided.profile, status = decided.outcome, note = decided.note, why = decided.why,
                account = decided.account, title = decided.title, spend = decided.spend, requestedFrom = decided.requestedFrom,
                createdAt = decided.createdAt, capability = decided.capability,
            ),
        )

        /** A product request as the provisioner says it ended; null while it still waits. */
        fun of(waiting: WaitingProductRequest, answer: ProductRequest, api: String, here: Boolean): Record? {
            val outcome = answer.outcome() ?: return null
            val failed = outcome == ProductRequest.Outcome.FAILED
            return Record(
                waiting.request.id, api, outcome == ProductRequest.Outcome.APPROVED || failed,
                (if (here) null else parseTime(answer.decidedAt)?.toEpochMilli()) ?: System.currentTimeMillis(),
                waiting.code, elsewhere = !here, by = if (here) null else answer.decidedBy?.let(::approverName),
                lapsed = outcome == ProductRequest.Outcome.LAPSED, failure = if (failed) answer.error.orEmpty() else null, product = waiting.request,
            )
        }
    }
}

/** One line of the chat: a decision made before, or a request that waits. */
sealed interface FeedItem {
    val id: String
    val at: Instant
    val who: String

    data class Done(val record: Record) : FeedItem {
        override val id get() = record.id
        override val at get() = record.asked
        override val who get() = record.grant?.env ?: record.deploy?.rule ?: record.product?.let { it.requestedBy ?: it.product }.orEmpty()
    }
    data class Grant(val grant: InboxGrant) : FeedItem {
        override val id get() = grant.id
        override val at: Instant get() = parseTime(grant.createdAt) ?: Instant.now()
        override val who get() = grant.env
    }
    data class Deploy(val deploy: InboxDeploy) : FeedItem {
        override val id get() = deploy.id
        override val at: Instant get() = parseTime(deploy.createdAt) ?: Instant.now()
        override val who get() = deploy.rule
    }
    data class Product(val waiting: WaitingProductRequest) : FeedItem {
        override val id get() = waiting.request.id
        override val at: Instant get() = parseTime(waiting.request.createdAt) ?: Instant.now()
        override val who get() = waiting.request.requestedBy ?: waiting.request.product
    }
}
