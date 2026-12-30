package dev.shipkey.kit

import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import kotlinx.serialization.json.JsonPrimitive

/**
 * A P-256 key that signs for this device: its requests to an issuer's inbox, or (as an approver) the assertions
 * themselves. The private half stays wherever the app keeps it (the Android Keystore on a phone).
 */
interface P256Signer {
    val spki: ByteArray                             // SubjectPublicKeyInfo DER, 91 bytes
    fun sign(message: ByteArray): ByteArray         // ECDSA over SHA-256 of the message, DER
}

object PublicKeys {
    /** What a person compares between the app and the issuer's page: the first 8 bytes of the SHA-256 of the SPKI. */
    fun fingerprint(spki: ByteArray): String = sha256(spki).copyOf(8).hex(" ")

    /** The id an issuer gives a device: derived from its key, so the app knows it before the issuer answers. */
    fun deviceId(spki: ByteArray): String = "dv-" + sha256(spki).copyOf(10).hex()

    /** The credential id an issuer lists this phone's own key under as an approver: derived from the key, so it needs no storage. */
    fun credentialId(spki: ByteArray): ByteArray = sha256(spki).copyOf(16)
}

/** A key in memory, for tests and the demo. */
class SoftwareSigner : P256Signer {
    private val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
    override val spki: ByteArray get() = pair.public.encoded
    override fun sign(message: ByteArray): ByteArray =
        Signature.getInstance("SHA256withECDSA").run { initSign(pair.private); update(message); sign() }
}

/**
 * A WebAuthn assertion made by a key the app holds itself: what a passkey's authenticator would answer, assembled
 * here. The issuer verifies it exactly like a passkey's: relying party hash, user presence and verification flags,
 * client data with its challenge and origin, signature over both.
 *
 * It comes in two halves, because the signature is made inside the system's own prompt (BiometricPrompt).
 */
class LocalAssertion(options: AssertionOptions, origin: String, private val credentialId: ByteArray) {
    // Field order and spelling as browsers write them; the issuer reads it as JSON.
    private val clientData = """{"type":"webauthn.get","challenge":${JsonPrimitive(options.publicKey.challenge)},"origin":${JsonPrimitive(origin)},"crossOrigin":false}""".toByteArray()
    // User present and user verified (the key needs the person to sign), no signature counter.
    private val authenticator = sha256(options.publicKey.rpId.toByteArray()) + byteArrayOf(0x05, 0, 0, 0, 0)

    val message: ByteArray = authenticator + sha256(clientData)

    fun credential(signature: ByteArray) = AssertionCredential(credentialId, clientData, authenticator, signature)

    companion object {
        /** WebAuthn's own rule: the RP ID is the host asked, or a parent domain of it. */
        fun mayUse(host: String, rpId: String): Boolean = rpId.isNotEmpty() && (host.equals(rpId, true) || host.endsWith(".$rpId", true))
    }
}
