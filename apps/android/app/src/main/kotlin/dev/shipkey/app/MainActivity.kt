package dev.shipkey.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.fragment.app.FragmentActivity
import dev.shipkey.app.ui.Root

// A FragmentActivity because BiometricPrompt needs one.
class MainActivity : FragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(0), SystemBarStyle.dark(0))
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) take(intent)
        setContent { Root(model) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        take(intent)
    }

    override fun onResume() {
        super.onResume()
        model.signer.activity = this
        model.cameToFront()
    }

    override fun onDestroy() {
        if (model.signer.activity === this) model.signer.activity = null
        super.onDestroy()
    }

    /** An approval link opened from a notice, a message or a page, or a tapped notification. */
    private fun take(intent: Intent) {
        val pushed = intent.getStringExtra(Notifications.REQUEST)
        val data = intent.data
        when {
            // Opened again from the recent apps: the link was answered to already.
            intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0 -> Unit
            pushed != null -> model.openPushed(pushed)
            intent.action == Intent.ACTION_VIEW && data != null -> model.open(data.toString())
        }
    }
}
