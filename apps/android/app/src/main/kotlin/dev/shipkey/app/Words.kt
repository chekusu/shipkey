package dev.shipkey.app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.text.format.DateUtils
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import dev.shipkey.kit.IssuerException
import java.text.NumberFormat
import java.time.Instant
import java.util.Currency

/** What went wrong, in the app's language. A link opened after its request was decided does not read like a broken one. */
fun Context.describe(err: Throwable): String = when (err) {
    is IssuerException.Api -> when {
        err.status == 429 -> getString(R.string.error_too_many)
        err.code == "request_already_approved" -> getString(R.string.error_already_approved)
        err.code == "request_rejected" -> getString(R.string.error_rejected)
        err.code == "request_lapsed" -> getString(R.string.error_lapsed)
        err.code == "check_code_unknown" -> getString(R.string.error_code_unknown)
        err.code == "needs_owner" -> getString(R.string.member_confirm)
        err.code == "not_yours" -> getString(R.string.error_not_yours)
        err.code == "invite_invalid" -> getString(R.string.error_invite)
        else -> err.message.orEmpty()
    }
    is IssuerException -> getString(R.string.error_not_an_issuer)
    is SignException.KeyGone -> getString(R.string.error_key_gone)
    is SignException.Unavailable -> getString(R.string.error_no_signature, err.reason)
    is java.io.IOException -> getString(R.string.error_network)
    else -> err.message ?: err.javaClass.simpleName
}

fun money(value: Double, currency: String = "USD"): String = NumberFormat.getCurrencyInstance().run {
    this.currency = runCatching { Currency.getInstance(currency) }.getOrDefault(Currency.getInstance("USD"))
    minimumFractionDigits = if (value == Math.rint(value)) 0 else 2
    maximumFractionDigits = if (value == Math.rint(value)) 0 else 4
    format(value)
}

fun dollars(value: Double): String = money(value)

/** "3 minutes ago" */
fun ago(time: Instant): String = DateUtils.getRelativeTimeSpanString(time.toEpochMilli(), System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS).toString()

fun Context.clock(time: Instant): String = DateUtils.formatDateTime(this, time.toEpochMilli(), DateUtils.FORMAT_SHOW_TIME)
fun Context.dayAndClock(time: Instant): String =
    DateUtils.formatDateTime(this, time.toEpochMilli(), DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_ABBREV_MONTH)

object Browser {
    /**
     * A page in the browser, named outright: a link of the domain this build belongs to would otherwise come straight
     * back to the app.
     */
    fun open(context: Context, url: String) {
        val browser = CustomTabsClient.getPackageName(context, null) ?: anyBrowser(context)
        val dark = CustomTabColorSchemeParams.Builder().setToolbarColor(context.getColor(R.color.background)).build()
        val tab = CustomTabsIntent.Builder().setDefaultColorSchemeParams(dark).setShowTitle(true).build()
        tab.intent.setPackage(browser)
        if (context !is android.app.Activity) tab.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { tab.launchUrl(context, Uri.parse(url)) }
            .onFailure { context.model.problem = context.getString(R.string.no_browser) }
    }

    private fun anyBrowser(context: Context): String? {
        val page = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com")).addCategory(Intent.CATEGORY_BROWSABLE)
        val found = context.packageManager.resolveActivity(page, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
        return found?.takeIf { it != "android" && it != context.packageName }
    }
}
