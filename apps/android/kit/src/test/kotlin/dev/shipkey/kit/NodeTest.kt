package dev.shipkey.kit

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test

/** The clients against a real issuer: a shipkey-node that scripts/with-node.ts starts. Skipped without one. */
class NodeTest {
    private val local = System.getenv("SHIPKEY_NODE_URL").orEmpty()
    private val host = System.getenv("SHIPKEY_NODE_HOST").orEmpty()
    private val origin = "https://$host"

    /** Requests go to the node's local port; what is signed still names its real address. */
    private val transport = object : Transport {
        val web = HttpsTransport()
        override suspend fun send(url: String, body: ByteArray?, headers: Map<String, String>) = web.send(url.replace(origin, local), body, headers)
    }

    private suspend fun ask(env: String, why: String, key: String? = null, profile: String? = null): Map<String, String> {
        val body = """{"env":"$env","why":"$why"${if (profile != null) ""","profile":"$profile"""" else ""}}""".toByteArray()
        val answer = transport.send("$origin/grants", body, mapOf("content-type" to "application/json") + if (key != null) mapOf("x-cloud-env-key" to key) else emptyMap())
        assertTrue(answer.body, answer.status in 200..201)
        return ShipkeyJson.parseToJsonElement(answer.body).jsonObject.filterValues { it is kotlinx.serialization.json.JsonPrimitive }.mapValues { it.value.jsonPrimitive.content }
    }

    @Test fun `sets up, pairs, approves, rejects and unpairs`() = runBlocking {
        assumeTrue("no node: run it with scripts/with-node.ts", local.isNotEmpty())
        val deployment = IssuerClient.deployment(origin, transport)!!
        val api = deployment.api!!
        assertTrue(deployment.isNode)
        assertEquals(host, deployment.rpId)

        val approver = SoftwareSigner()
        fun sign(options: AssertionOptions, by: P256Signer = approver): AssertionCredential {
            assertTrue(LocalAssertion.mayUse(host, options.publicKey.rpId))
            return LocalAssertion(options, origin, PublicKeys.credentialId(by.spki)).run { credential(by.sign(message)) }
        }
        val setup = NodeSetupClient(api, transport)
        setup.addApprover(System.getenv("SHIPKEY_NODE_CODE"), ApproverEntry.of(approver.spki, "Test phone"))
        refused("invite_invalid") { setup.addApprover(System.getenv("SHIPKEY_NODE_CODE"), ApproverEntry.of(SoftwareSigner().spki, "Another")) }

        val device = DeviceClient(api, SoftwareSigner(), transport)
        refused("device_unauthorized") { device.inbox() }
        assertEquals(device.deviceId, device.pair("Test phone", sign(device.pairOptions("Test phone"))).id)
        assertTrue(device.inbox().grants.isEmpty())

        // A stranger's request is reached by its code only, and its approval gives the environment its key.
        val issuer = IssuerClient(api, transport)
        val first = ask("claude-test", "Try the Android app")
        assertTrue(device.inbox().grants.isEmpty())
        val request = issuer.find(first.getValue("code"))
        assertEquals("Try the Android app", request.why)
        assertEquals(true, request.manifestCurrent)
        assertEquals(listOf("openai"), request.manifest!!.groups.single().items)
        val code = first.getValue("code")
        refused("passkey_invalid") { issuer.decideGrant(request.id, Decision.APPROVE, code, sign(issuer.grantOptions(request.id, Decision.APPROVE, code), SoftwareSigner())) }
        val approved = issuer.decideGrant(request.id, Decision.APPROVE, code, sign(issuer.grantOptions(request.id, Decision.APPROVE, code)))
        assertTrue(approved.isGranted)
        refused("request_already_approved") { issuer.find(code) }

        // It is known, so when it asks for a profile it does not hold, that waits in the inbox, and a rejection takes it out.
        val second = ask("claude-test", "Once more", approved.envKeyValue, "media")
        assertEquals("pending", second["status"])
        val waiting = device.inbox().grants.single()
        assertEquals(second["code"], waiting.code)
        assertEquals("Once more", waiting.summary.purpose)
        val rejected = issuer.decideGrant(waiting.id, Decision.REJECT, waiting.code, sign(issuer.grantOptions(waiting.id, Decision.REJECT, waiting.code)))
        assertFalse(rejected.isGranted)
        assertTrue(device.inbox().grants.isEmpty())

        val held = issuer.list(sign(issuer.listOptions())).grants.filter { it.isGranted }
        assertTrue(held.isNotEmpty())
        issuer.revoke(held.first().id, sign(issuer.revokeOptions(held.first().id)))
        assertTrue(issuer.list(sign(issuer.listOptions())).grants.none { it.isGranted })

        device.unpair()
        refused("device_unauthorized") { device.inbox() }
    }

    private suspend fun refused(code: String, act: suspend () -> Unit) {
        try { act() } catch (err: IssuerException.Api) { return assertEquals(code, err.code) }
        fail("expected $code")
    }
}
