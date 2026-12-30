package dev.shipkey.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

/** What a notification says: who asks, and what for. */
data class Notice(val id: String, val title: String, val text: String)

object Notifications {
    const val REQUEST = "dev.shipkey.app.REQUEST"      // the intent extra that names the tapped request
    private const val CHANNEL = "requests"

    fun createChannel(context: Context) {
        val channel = NotificationChannel(CHANNEL, context.getString(R.string.channel_requests), NotificationManager.IMPORTANCE_HIGH)
        channel.description = context.getString(R.string.channel_requests_detail)
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    fun allowed(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    @Suppress("MissingPermission")
    fun show(context: Context, notice: Notice) {
        if (!allowed(context)) return
        // The id is in the intent's identity too, so each notification opens its own request.
        val open = Intent(context, MainActivity::class.java).setAction("$REQUEST.${notice.id}").putExtra(REQUEST, notice.id)
        val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        fun base() = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification).setColor(context.getColor(R.color.green))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE).setPriority(NotificationCompat.PRIORITY_HIGH)
        // On a locked screen that hides private words, only that something waits.
        val hidden: Notification = base().setContentTitle(context.getString(R.string.push_title_plain)).build()
        val shown = base()
            .setContentTitle(notice.title).setContentText(notice.text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(notice.text))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(hidden)
            .setContentIntent(tap).setAutoCancel(true).setOnlyAlertOnce(true)
            .build()
        NotificationManagerCompat.from(context).notify(notice.id, 1, shown)
    }

    fun clear(context: Context, id: String) = NotificationManagerCompat.from(context).cancel(id, 1)
}

/** Looks for new requests every 15 minutes, the shortest Android allows: how a phone without pushes hears of them. */
class InboxWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        applicationContext.model.refresh()
        return Result.success()
    }

    companion object {
        private const val NAME = "inbox"

        fun schedule(context: Context, wanted: Boolean) {
            val work = WorkManager.getInstance(context)
            if (!wanted) { work.cancelUniqueWork(NAME); return }
            val request = PeriodicWorkRequestBuilder<InboxWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            work.enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, request)
        }
    }
}

/**
 * A push says only that something waits. What it is, the phone reads from the issuer itself with its own key, so
 * nobody in between learns it.
 */
class PushService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        val id = message.data["id"]
        val read = runBlocking { withTimeoutOrNull(9_000) { model.refresh() } } != null
        // Not read in time (no network, a slow issuer): say that something waits, and read it when it is opened.
        if (!read && id != null) Notifications.show(this, Notice(id, getString(R.string.push_title_plain), getString(R.string.push_text_plain)))
    }

    override fun onNewToken(token: String) = model.tookPushToken(token)

    companion object {
        val configured: Boolean get() = BuildConfig.FIREBASE_APP_ID.isNotEmpty()

        /** Asks Firebase for this phone's address: only in a build that has a project, and only once an issuer can use it. */
        fun start(context: Context) {
            if (!configured) return
            if (FirebaseApp.getApps(context).isEmpty()) FirebaseApp.initializeApp(context, FirebaseOptions.Builder()
                .setApplicationId(BuildConfig.FIREBASE_APP_ID).setApiKey(BuildConfig.FIREBASE_API_KEY)
                .setProjectId(BuildConfig.FIREBASE_PROJECT_ID).setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID).build())
            FirebaseMessaging.getInstance().token.addOnSuccessListener { context.model.tookPushToken(it) }
        }
    }
}
