package dev.shipkey.kit

import java.security.MessageDigest
import java.util.Base64

/** WebAuthn's byte fields travel as base64url without padding, as the issuer's approval page sends them. */
object Base64Url {
    private val alphabet = Regex("^[A-Za-z0-9_-]*$")

    fun encode(data: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(data)

    fun decode(text: String): ByteArray? {
        if (!alphabet.matches(text) || text.length % 4 == 1) return null
        return runCatching { Base64.getUrlDecoder().decode(text) }.getOrNull()
    }
}

fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

internal fun ByteArray.hex(separator: String = ""): String = joinToString(separator) { "%02x".format(it) }
