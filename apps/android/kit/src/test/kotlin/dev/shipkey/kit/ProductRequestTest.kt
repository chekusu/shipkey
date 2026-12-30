package dev.shipkey.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the app may approve itself: only a plan it shows whole. */
class ProductRequestTest {
    private fun read(more: String = "") = ShipkeyJson.decodeFromString<ProductRequests>(
        """{"requests":[{"code":"ABCD","request":{"id":"r1","status":"pending","product":"acme","worker":"acme-api","secretName":"TOKEN","providers":["openai"],"days":90,
            "audience":null,"note":"why","token":null,"error":null,"backend":null,"domain":null,"email":null,"deploy":null$more}}]}""",
    ).requests.single().request

    @Test fun aTokenAloneIsWhole() {
        assertTrue(read().isWholeHere)
        assertEquals(emptyList<String>(), read().other)
    }

    @Test fun everyOtherPartGoesToThePage() {
        for (part in listOf("apple" to """{"bundleId":"a.b","name":"Acme"}""", "domain" to """{"name":"acme.com","total":"10.00","currency":"USD"}""", "email" to """{"name":"Acme"}"""))
            assertFalse(part.first, read(""","${part.first}":${part.second}""").isWholeHere)
        for (part in listOf("backend", "deploy", "somethingNew")) {
            val request = read(""","$part":{"product":"acme"}""")
            assertFalse(part, request.isWholeHere)
            assertEquals(listOf(part), request.other)
        }
    }

    @Test fun aKeptRequestRemembersItsParts() {
        val kept = ShipkeyJson.encodeToString(read(""","deploy":{"repo":"x"}"""))
        assertEquals(listOf("deploy"), ShipkeyJson.decodeFromString<ProductRequest>(kept).other)
    }
}
