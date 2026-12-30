package dev.shipkey.app

import android.app.Application

class ShipkeyApplication : Application() {
    lateinit var model: AppModel
        private set

    override fun onCreate() {
        super.onCreate()
        Notifications.createChannel(this)
        model = AppModel(this)
        model.start()
    }
}

val android.content.Context.model: AppModel get() = (applicationContext as ShipkeyApplication).model
