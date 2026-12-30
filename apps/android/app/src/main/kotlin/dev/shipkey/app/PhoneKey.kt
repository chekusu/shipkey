package dev.shipkey.app

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import dev.shipkey.kit.P256Signer
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * A P-256 key made in the phone's secure hardware (StrongBox where it has one, else the TEE). It never leaves it.
 */
class PhoneKey private constructor(private val key: PrivateKey, override val spki: ByteArray) : P256Signer {
    enum class Purpose(val alias: String) {
        /** Signs this device's inbox requests; no prompt, so that it can look for new requests in the background. */
        DEVICE("shipkey.device.v1"),
        /** Signs approvals; every signature needs the person (fingerprint, face or screen lock). */
        APPROVER("shipkey.approver.v1"),
    }

    override fun sign(message: ByteArray): ByteArray = signature().run { update(message); sign() }

    /**
     * A signature begun with this key. The approver's completes only inside BiometricPrompt. Throws
     * KeyPermanentlyInvalidatedException once the phone's fingerprints or lock have changed.
     */
    fun signature(): Signature = Signature.getInstance("SHA256withECDSA").apply { initSign(key) }

    /** What the prompt has to ask for: a phone without a strong fingerprint or face reader made its key for the screen lock. */
    val authenticators: Int
        get() {
            if (Build.VERSION.SDK_INT < 30) return BIOMETRIC_STRONG
            val info = KeyFactory.getInstance(key.algorithm, STORE).getKeySpec(key, KeyInfo::class.java)
            return if (info.userAuthenticationType and KeyProperties.AUTH_DEVICE_CREDENTIAL != 0) BIOMETRIC_STRONG or DEVICE_CREDENTIAL else BIOMETRIC_STRONG
        }

    companion object {
        private const val STORE = "AndroidKeyStore"
        private val store: KeyStore get() = KeyStore.getInstance(STORE).apply { load(null) }

        fun load(purpose: Purpose): PhoneKey? {
            val store = store
            val key = store.getKey(purpose.alias, null) as? PrivateKey ?: return null
            return PhoneKey(key, store.getCertificate(purpose.alias)?.publicKey?.encoded ?: return null)
        }

        fun delete(purpose: Purpose) = store.deleteEntry(purpose.alias)

        fun create(purpose: Purpose, context: Context): PhoneKey {
            load(purpose)?.let { return it }
            try {
                generate(purpose, context, strongBox = Build.VERSION.SDK_INT >= 28)
            } catch (_: StrongBoxUnavailableException) {
                generate(purpose, context, strongBox = false)
            }
            return load(purpose) ?: error("the key was not kept")
        }

        private fun generate(purpose: Purpose, context: Context, strongBox: Boolean) {
            val spec = KeyGenParameterSpec.Builder(purpose.alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setIsStrongBoxBacked(strongBox)
            if (purpose == Purpose.APPROVER) {
                spec.setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
                val biometric = BiometricManager.from(context).canAuthenticate(BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS
                if (Build.VERSION.SDK_INT >= 30) {
                    // 0 seconds: every single signature asks.
                    spec.setUserAuthenticationParameters(0, if (biometric) KeyProperties.AUTH_BIOMETRIC_STRONG else KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
                }
            }
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).apply { initialize(spec.build()) }.generateKeyPair()
        }
    }
}
