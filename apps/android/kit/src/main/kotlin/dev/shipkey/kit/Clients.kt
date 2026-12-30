package dev.shipkey.kit

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationStrategy
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

class HttpAnswer(val status: Int, val body: String)

interface Transport {
    /** POST with a JSON [body], or GET without one. */
    suspend fun send(url: String, body: ByteArray?, headers: Map<String, String>): HttpAnswer
}

/** Plain HTTPS with nothing kept between requests: no cookies, no cache, no credentials, and no redirect followed. */
class HttpsTransport : Transport {
    private val client = OkHttpClient.Builder()
        .callTimeout(20, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    override suspend fun send(url: String, body: ByteArray?, headers: Map<String, String>): HttpAnswer {
        val request = Request.Builder().url(url).apply {
            headers.forEach { (name, value) -> header(name, value) }
            // No media type on the body: the header says it, without a charset added.
            if (body != null) post(body.toRequestBody(null))
        }.build()
        return suspendCancellableCoroutine { waiting ->
            val call = client.newCall(request)
            waiting.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { if (waiting.isActive) waiting.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    val answer = runCatching { response.use { HttpAnswer(it.code, it.body.string()) } }
                    if (waiting.isActive) waiting.resumeWith(answer)
                }
            })
        }
    }
}

sealed class IssuerException(message: String) : Exception(message) {
    /** The issuer said no, in its own words. */
    class Api(val status: Int, val code: String?, val said: String?) : IssuerException(said ?: code ?: "HTTP $status")
    /** An answer that is not what an issuer sends. */
    class Unreadable : IssuerException("unreadable answer")
    /** Nothing at this address speaks shipkey. */
    class NotAnIssuer : IssuerException("not an issuer")
}

private val pathId = Regex("^[A-Za-z0-9_-]{1,128}$")

/** Ids come from the issuer or from a link; only what the issuer itself makes goes into a path. */
private fun segment(id: String): String = if (pathId.matches(id)) id else throw IssuerException.Unreadable()


/** What the clients below share: a JSON POST to one API, and its answer or the error it gave. */
open class JsonApi(val api: String, private val transport: Transport) {
    @Serializable private class Failure(val error: String? = null, val message: String? = null)

    protected open fun headers(url: String, body: ByteArray): Map<String, String> = emptyMap()

    protected suspend fun <B, A> post(path: String, body: B, takes: SerializationStrategy<B>, gives: DeserializationStrategy<A>, signed: Boolean = false): A {
        val url = api + path
        val data = ShipkeyJson.encodeToString(takes, body).toByteArray()
        val headers = mapOf("content-type" to "application/json") + if (signed) headers(url, data) else emptyMap()
        val answer = transport.send(url, data, headers)
        if (answer.status !in 200..299) {
            val failure = runCatching { ShipkeyJson.decodeFromString<Failure>(answer.body) }.getOrNull()
            throw IssuerException.Api(answer.status, failure?.error, failure?.message)
        }
        return runCatching { ShipkeyJson.decodeFromString(gives, answer.body) }.getOrElse { throw IssuerException.Unreadable() }
    }

    protected suspend inline fun <reified B, reified A> call(path: String, body: B, signed: Boolean = false): A =
        post(path, body, serializer<B>(), serializer<A>(), signed)

    protected suspend inline fun <reified A> call(path: String, signed: Boolean = false): A =
        call<Map<String, String>, A>(path, emptyMap(), signed)
}

/**
 * The issuer's approval endpoints (packages/issuer/README.md in the shipkey repository). The client holds no secret:
 * a decision is only accepted with an approver's assertion over the challenge the issuer made for it.
 */
class IssuerClient(api: String, transport: Transport) : JsonApi(api, transport) {
    @Serializable private class GrantDecision(val code: String, val credential: AssertionCredential)
    @Serializable private class Signed(val credential: AssertionCredential)

    suspend fun find(code: String): GrantRequest = call("/approvals/find", mapOf("code" to code))

    suspend fun grantOptions(id: String, decision: Decision, code: String): AssertionOptions =
        call("/grants/${segment(id)}/${decision.path}/options", mapOf("code" to code))

    suspend fun decideGrant(id: String, decision: Decision, code: String, credential: AssertionCredential): GrantRequest =
        call("/grants/${segment(id)}/${decision.path}", GrantDecision(code, credential))

    suspend fun deploy(id: String): DeployApproval = call("/ci/approvals/${segment(id)}")

    suspend fun deployOptions(id: String, decision: Decision): AssertionOptions = call("/ci/approvals/${segment(id)}/${decision.path}/options")

    suspend fun decideDeploy(id: String, decision: Decision, credential: AssertionCredential): DeployApproval =
        call("/ci/approvals/${segment(id)}/${decision.path}", Signed(credential))

    /** Every grant of the last 30 days and every live one: behind an approver's assertion. */
    suspend fun listOptions(): AssertionOptions = call("/admin/list/options")
    suspend fun list(credential: AssertionCredential): GrantList = call("/admin/list", Signed(credential))

    /** Revoking ends every grant of the grant's environment and its right to renew. */
    suspend fun revokeOptions(id: String): AssertionOptions = call("/grants/${segment(id)}/revoke/options")
    suspend fun revoke(id: String, credential: AssertionCredential) { call<Signed, JsonElement>("/grants/${segment(id)}/revoke", Signed(credential)) }

    companion object {
        /** What the deployment at this origin says about itself; null from an issuer too old to say. */
        suspend fun deployment(origin: String, transport: Transport): DeploymentInfo? {
            val answer = transport.send("$origin/.well-known/shipkey.json", null, mapOf("accept" to "application/json"))
            if (answer.status == 404) return null
            val info = if (answer.status == 200) runCatching { ShipkeyJson.decodeFromString<DeploymentInfo>(answer.body) }.getOrNull() else null
            return info?.takeIf { it.version == 1 } ?: throw IssuerException.NotAnIssuer()
        }
    }
}

/** This phone's address for pushes: its FCM registration token and the build it belongs to. */
data class PushRegistration(val token: String, val app: String)

/**
 * An issuer's device endpoints (packages/issuer/README.md, "Paired devices"), and a provisioner's for product
 * requests. Pairing takes an approver's assertion; what is listed takes the device key's signature over the request.
 */
class DeviceClient(api: String, private val signer: P256Signer, transport: Transport, private val now: () -> Long = System::currentTimeMillis) : JsonApi(api, transport) {
    @Serializable private class Pairing(val publicKey: String, val name: String, val credential: AssertionCredential? = null)
    @Serializable private class Paired(val device: DeviceInfo)
    @Serializable private class ProductDecision(val action: String, val code: String, val credential: AssertionCredential)

    private val publicKey = Base64Url.encode(signer.spki)
    val deviceId: String = PublicKeys.deviceId(signer.spki)

    override fun headers(url: String, body: ByteArray): Map<String, String> {
        val time = now().toString()
        val signature = signer.sign(message("POST", java.net.URI(url).rawPath, time, body))
        return mapOf("x-shipkey-device" to deviceId, "x-shipkey-time" to time, "x-shipkey-signature" to Base64Url.encode(signature))
    }

    suspend fun pairOptions(name: String): AssertionOptions = call("/devices/pair/options", Pairing(publicKey, name))
    suspend fun pair(name: String, credential: AssertionCredential): DeviceInfo = call<Pairing, Paired>("/devices/pair", Pairing(publicKey, name, credential)).device

    /**
     * The page that pairs this device's key with a passkey in a browser, for an issuer whose passkeys this build may
     * not use natively. The fragment never leaves the browser.
     */
    fun pairPage(name: String): String =
        "$api/pair#k=$publicKey&n=" + java.net.URLEncoder.encode(name, "UTF-8").replace("+", "%20").replace("*", "%2A").replace("%7E", "~")

    suspend fun inbox(push: PushRegistration? = null): Inbox =
        call("/app/inbox", if (push == null) emptyMap() else mapOf("fcmToken" to push.token, "androidApp" to push.app), signed = true)

    suspend fun unpair() { call<JsonElement>("/app/unpair", signed = true) }

    suspend fun productRequests(): ProductRequests = call("/app/requests", signed = true)
    suspend fun productRequest(code: String): ProductRequest = call<Map<String, String>, ProductRequestAnswer>("/approvals/find", mapOf("code" to code)).request
    suspend fun productOptions(decision: Decision, code: String): AssertionOptions = call("/actions/options", mapOf("action" to decision.path, "code" to code))
    suspend fun decideProduct(decision: Decision, code: String, credential: AssertionCredential): ProductRequest =
        call<ProductDecision, ProductRequestAnswer>("/actions/act", ProductDecision(decision.path, code, credential)).request

    companion object {
        /** What the device key signs for a request (the issuer checks the same string). */
        fun message(method: String, path: String, time: String, body: ByteArray): ByteArray =
            "shipkey-app:v1\n$method\n$path\n$time\n${Base64Url.encode(sha256(body))}".toByteArray()
    }
}

/** This phone's own key, as the entry an issuer lists its approvers by. */
@Serializable
data class ApproverEntry(val id: String, val name: String, val publicKey: String) {
    companion object {
        fun of(spki: ByteArray, name: String) =
            ApproverEntry(Base64Url.encode(PublicKeys.credentialId(spki)), name.filter { it != '"' && it != '\\' }.take(60), Base64Url.encode(spki))
    }
}

/**
 * A self-hosted node's setup (`shipkey-node invite`): this phone's own key becomes one of the node's approvers. The
 * one-time code is the authority: only someone at the node can make one, it is good once, for 30 minutes.
 */
class NodeSetupClient(api: String, transport: Transport) : JsonApi(api, transport) {
    @Serializable private class Body(val code: String, val approver: ApproverEntry)
    suspend fun addApprover(code: String, approver: ApproverEntry) { call<Body, JsonElement>("/node/approvers", Body(code, approver)) }
}
