package dev.shipkey.kit

import java.net.URI
import java.net.URLDecoder

/**
 * A link an issuer hands out, as a QR code, in a notice or typed in:
 *
 *     https://<host><base>/#<CODE>         a grant request, by its check code (also <base>#<CODE>)
 *     https://<host><base>/deploy#<ID>     a deploy approval
 *     https://<host><base>/pair            pairing this device with the issuer
 *     https://<host>/node/setup#<CODE>     a self-hosted node's one-time setup code: this phone becomes an approver
 *
 * The app never trusts a link beyond where it points: what is being approved is read from the issuer itself, and the
 * signature is only for the issuer's own relying party.
 */
data class ApprovalLink(val origin: String, val api: String, val kind: Kind) {
    sealed interface Kind {
        data class Grant(val code: String) : Kind
        data class Deploy(val id: String) : Kind
        data object Pair : Kind
        data class Setup(val code: String) : Kind
    }

    val host: String get() = URI(origin).host

    /** The same link again, e.g. to open the issuer's own approval page in a browser. */
    val url: String
        get() = when (kind) {
            is Kind.Grant -> (if (api == origin) "$api/" else api) + "#" + kind.code
            is Kind.Deploy -> "$api/deploy#${kind.id}"
            Kind.Pair -> "$api/pair"
            is Kind.Setup -> "$api/node/setup#${kind.code}"
        }

    companion object {
        private val setupCode = Regex("^[A-Z0-9]{16}$")
        private val deployId = Regex("^ca-[0-9a-f]{24}$")
        private val code = Regex("^[A-Z0-9]{4}-?[A-Z0-9]{4}$")

        fun parse(text: String): ApprovalLink? {
            val parts = LinkParts.of(text) ?: return null
            var path = parts.path
            val kind = when {
                path.endsWith("/node/setup") -> {
                    val given = parts.fragment.uppercase()
                    if (!setupCode.matches(given)) return null
                    path = path.removeSuffix("/node/setup")
                    Kind.Setup(given)
                }
                path.endsWith("/deploy") -> {
                    if (!deployId.matches(parts.fragment)) return null
                    path = path.removeSuffix("/deploy")
                    Kind.Deploy(parts.fragment)
                }
                // The pairing page's fragment is for the page itself (a device key the app hands it), never for the app.
                path.endsWith("/pair") -> {
                    path = path.removeSuffix("/pair")
                    Kind.Pair
                }
                else -> Kind.Grant(checkCode(parts.fragment) ?: return null)
            }
            return ApprovalLink(parts.origin, parts.origin + path, kind)
        }

        /** A check code as people type it: eight letters and digits, with or without the dash in the middle. */
        fun checkCode(text: String): String? = text.trim().uppercase().takeIf { code.matches(it) }
    }
}

/**
 * A provisioner's link to a product token request, as its mail hands it out: `https://<host><base>/provision/#<CODE>`.
 * The request is decided in the gateway's chat, so the link only says which host and which check code.
 */
data class ProductLink(val origin: String, val url: String, val code: String) {
    val host: String get() = URI(origin).host

    /** Whether a waiting request's check code is this one: dashes and case aside. */
    fun matches(other: String): Boolean = plainCode(other) == plainCode(code)

    companion object {
        fun parse(text: String): ProductLink? {
            val parts = LinkParts.of(text) ?: return null
            if (!parts.path.endsWith("/provision")) return null
            val code = ApprovalLink.checkCode(parts.fragment) ?: return null
            return ProductLink(parts.origin, "${parts.origin}${parts.path}/#$code", code)
        }
    }
}

/** A check code as it is compared: letters and digits only, upper case. */
fun plainCode(code: String): String = code.uppercase().filter { it.isLetterOrDigit() }

/** What both kinds of links share: https, a host, no credentials, no query, a plain path. */
private class LinkParts(val origin: String, val path: String, val fragment: String) {
    companion object {
        private val plainPath = Regex("^(/[A-Za-z0-9._~-]+)*$")

        fun of(text: String): LinkParts? {
            val trimmed = text.trim()
            if (trimmed.length > 2048) return null
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", ignoreCase = true) || uri.rawQuery != null) return null
            val host = uri.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
            if (uri.rawUserInfo != null || uri.rawAuthority?.contains('@') == true) return null
            val path = (uri.rawPath ?: "").trimEnd('/')
            if (!plainPath.matches(path) || path.split('/').any { it == "." || it == ".." }) return null
            val fragment = runCatching { URLDecoder.decode((uri.rawFragment ?: "").replace("+", "%2B"), "UTF-8") }.getOrNull() ?: return null
            return LinkParts("https://$host" + (if (uri.port >= 0) ":${uri.port}" else ""), path, fragment)
        }
    }
}
