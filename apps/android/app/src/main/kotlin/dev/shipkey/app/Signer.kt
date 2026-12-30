package dev.shipkey.app

import android.content.Context
import android.content.pm.PackageManager
import android.security.keystore.KeyPermanentlyInvalidatedException
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.fragment.app.FragmentActivity
import dev.shipkey.kit.ApproverEntry
import dev.shipkey.kit.AssertionCredential
import dev.shipkey.kit.AssertionOptions
import dev.shipkey.kit.Base64Url
import dev.shipkey.kit.DeploymentInfo
import dev.shipkey.kit.IssuerException
import dev.shipkey.kit.LocalAssertion
import dev.shipkey.kit.PublicKeys
import dev.shipkey.kit.ShipkeyJson
import dev.shipkey.kit.sha256
import java.net.URI
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

sealed class SignException(message: String) : Exception(message) {
    class Cancelled : SignException("cancelled")
    /** Neither this phone's key nor a passkey can sign here: the issuer's own page can. */
    class NotHere : SignException("not here")
    /** The system would not sign, and why, in its own words. */
    class Unavailable(val reason: String) : SignException(reason)
    /** The phone's fingerprints or lock changed, which ends its key. */
    class KeyGone : SignException("key gone")
}

/** Asks for a signature: the only place a prompt is raised from, one at a time. */
interface Signer {
    var activity: FragmentActivity?
    /** Signs what the issuer at [origin] asks. [deployment] is what it says about itself. */
    suspend fun sign(options: AssertionOptions, origin: String, deployment: DeploymentInfo?): AssertionCredential
}

class SystemSigner(private val context: Context, private val key: () -> PhoneKey?, private val demoHost: String) : Signer {
    override var activity: FragmentActivity? = null
    private val prompts = Mutex()

    override suspend fun sign(options: AssertionOptions, origin: String, deployment: DeploymentInfo?): AssertionCredential = prompts.withLock {
        val host = URI(origin).host
        val rpId = options.publicKey.rpId
        // A phone's own key signs only for the host the options came from: the system ties a passkey to its domain,
        // and nothing does that for a key the app holds, so an issuer that answered with another issuer's RP ID and
        // challenge would otherwise get a signature the other one accepts.
        if (!LocalAssertion.mayUse(host, rpId)) throw SignException.NotHere()
        if (options.demo && demoHost.isNotEmpty() && host == demoHost && rpId == demoHost) return@withLock placeholder
        val own = key()?.takeIf { key -> options.publicKey.allowCredentials.any { it.id == Base64Url.encode(PublicKeys.credentialId(key.spki)) } }
        when {
            own != null -> signWithPhoneKey(own, options, origin)
            deployment != null && identity in deployment.androidApps -> signWithPasskey(options)
            else -> throw SignException.NotHere()
        }
    }

    /** "<application id>:<certificate SHA-256>": how an issuer names this build, once it lets it use its passkeys. */
    val identity: String by lazy {
        val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        val certificate = info.signingInfo?.apkContentsSigners?.firstOrNull()?.toByteArray()
        "${context.packageName}:" + certificate?.let { sha256(it).joinToString("") { byte -> "%02x".format(byte) } }
    }

    private fun front(): FragmentActivity = activity?.takeIf { !it.isFinishing } ?: throw SignException.Cancelled()

    private suspend fun signWithPhoneKey(key: PhoneKey, options: AssertionOptions, origin: String): AssertionCredential {
        val assertion = LocalAssertion(options, origin, PublicKeys.credentialId(key.spki))
        val signature = try { key.signature() } catch (_: KeyPermanentlyInvalidatedException) { throw SignException.KeyGone() }
        val activity = front()
        val authenticators = key.authenticators
        val signed = suspendCancellableCoroutine { waiting ->
            val prompt = BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (!waiting.isActive) return
                    waiting.resumeWith(runCatching { result.cryptoObject!!.signature!!.run { update(assertion.message); sign() } }
                        .recoverCatching { throw SignException.Unavailable(it.message.orEmpty()) })
                }
                override fun onAuthenticationError(code: Int, words: CharSequence) {
                    if (!waiting.isActive) return
                    waiting.resumeWithException(when (code) {
                        BiometricPrompt.ERROR_USER_CANCELED, BiometricPrompt.ERROR_NEGATIVE_BUTTON, BiometricPrompt.ERROR_CANCELED -> SignException.Cancelled()
                        else -> SignException.Unavailable(words.toString())
                    })
                }
            })
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle(activity.getString(R.string.sign_title))
                .setSubtitle(origin.removePrefix("https://"))
                .setAllowedAuthenticators(authenticators)
                .apply { if (authenticators and DEVICE_CREDENTIAL == 0) setNegativeButtonText(activity.getString(R.string.cancel)) }
                .build()
            prompt.authenticate(info, BiometricPrompt.CryptoObject(signature))
            waiting.invokeOnCancellation { ContextCompat.getMainExecutor(activity).execute { prompt.cancelAuthentication() } }
        }
        return assertion.credential(signed)
    }

    /** The system's passkey sheet: what the phone's passkey providers (Google, 1Password and other managers) hold for the issuer. */
    private suspend fun signWithPasskey(options: AssertionOptions): AssertionCredential {
        val option = GetPublicKeyCredentialOption(ShipkeyJson.encodeToString(options.publicKey))
        val answer = try {
            CredentialManager.create(context).getCredential(front(), GetCredentialRequest(listOf(option)))
        } catch (_: GetCredentialCancellationException) {
            throw SignException.Cancelled()
        } catch (err: GetCredentialException) {
            throw SignException.Unavailable(err.errorMessage?.toString() ?: err.type)
        }
        val passkey = answer.credential as? PublicKeyCredential ?: throw SignException.Unavailable(answer.credential.type)
        return runCatching { ShipkeyJson.decodeFromString<AssertionCredential>(passkey.authenticationResponseJson) }.getOrElse { throw IssuerException.Unreadable() }
    }

    private companion object {
        /** Nothing is signed for a demo issuer: a placeholder no real one would take. */
        val placeholder = AssertionCredential("demo".toByteArray(), "{}".toByteArray(), ByteArray(0), ByteArray(0))
    }
}

fun PhoneKey.entry(name: String): ApproverEntry = ApproverEntry.of(spki, name)
