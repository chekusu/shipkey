package dev.shipkey.kit

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinksTest {
    @Test fun grantLinks() {
        val root = ApprovalLink.parse("https://issuer.example.com/#abcd-1234")!!
        assertEquals(ApprovalLink.Kind.Grant("ABCD-1234"), root.kind)
        assertEquals("https://issuer.example.com", root.api)
        assertEquals("https://issuer.example.com/#ABCD-1234", root.url)
        for (text in listOf("https://issuer.example.com/keys#ABCD1234", "https://issuer.example.com/keys/#ABCD1234", " https://Issuer.Example.com/keys#ABCD1234\n")) {
            val link = ApprovalLink.parse(text)!!
            assertEquals("https://issuer.example.com/keys", link.api)
            assertEquals("https://issuer.example.com/keys#ABCD1234", link.url)
        }
    }

    @Test fun deployPairAndSetupLinks() {
        val deploy = ApprovalLink.parse("https://issuer.example.com/keys/deploy#ca-0123456789abcdef01234567")!!
        assertEquals(ApprovalLink.Kind.Deploy("ca-0123456789abcdef01234567"), deploy.kind)
        assertEquals("https://issuer.example.com/keys", deploy.api)
        assertEquals("https://issuer.example.com/keys/deploy#ca-0123456789abcdef01234567", deploy.url)
        val pair = ApprovalLink.parse("https://issuer.example.com:8443/pair#k=abc")!!
        assertEquals(ApprovalLink.Kind.Pair, pair.kind)
        assertEquals("https://issuer.example.com:8443", pair.origin)
        assertEquals("https://issuer.example.com:8443/pair", pair.url)
        assertEquals(ApprovalLink.Kind.Setup("ABCDEFGH12345678"), ApprovalLink.parse("https://keys.example.com/node/setup#abcdefgh12345678")!!.kind)
    }

    @Test fun whatIsNotALink() {
        for (text in listOf(
            "", "ABCD1234", "http://issuer.example.com/#ABCD1234", "shipkey://issuer.example.com/#ABCD1234",
            "https://issuer.example.com/", "https://issuer.example.com/#", "https://issuer.example.com/#ABC",
            "https://user:pw" + "@issuer.example.com/#ABCD1234", "https://issuer.example.com/?next=x#ABCD1234",
            "https://issuer.example.com/a b#ABCD1234", "https://issuer.example.com/../x#ABCD1234",
            "https://issuer.example.com/deploy#ABCD1234", "https://issuer.example.com/deploy#ca-XYZ",
            "https://issuer.example.com/#ABCD1234/../../grants", "https://issuer.example.com/#ABCD%2",
        )) assertNull(text, ApprovalLink.parse(text))
    }

    @Test fun productLinks() {
        for (text in listOf("https://issuer.example.com/provision/#2j79-wg7a", "https://Issuer.Example.com/provision#2J79-WG7A")) {
            val link = ProductLink.parse(text)!!
            assertEquals("https://issuer.example.com/provision/#2J79-WG7A", link.url)
            assertTrue(link.matches("2j79wg7a"))
            assertFalse(link.matches("2J79-WG7B"))
        }
        for (text in listOf("https://issuer.example.com/#ABCD-1234", "https://issuer.example.com/provision", "https://issuer.example.com/provision/vault#ABCD-1234"))
            assertNull(text, ProductLink.parse(text))
    }

    @Test fun base64Url() {
        val bytes = byteArrayOf(0xfb.toByte(), 0xff.toByte(), 0xfe.toByte(), 0, 1)
        assertEquals("-__-AAE", Base64Url.encode(bytes))
        assertArrayEquals(bytes, Base64Url.decode("-__-AAE"))
        assertNull(Base64Url.decode("+/8="))
        assertNull(Base64Url.decode("A"))
    }
}
