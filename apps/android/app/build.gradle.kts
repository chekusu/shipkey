import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// What a build owns: shipkey.properties (never committed; shipkey.properties.example shows it), or the same names as
// environment variables. The defaults build and run as they are.
val own = Properties().apply {
    rootProject.file("shipkey.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}
fun setting(name: String, default: String = ""): String =
    providers.environmentVariable(name).orNull?.ifEmpty { null } ?: own.getProperty(name) ?: default

android {
    namespace = "dev.shipkey.app"
    compileSdk { version = release(37) { minorApiLevel = 1 } }

    defaultConfig {
        applicationId = setting("SHIPKEY_APPLICATION_ID", "com.example.shipkey")
        minSdk = 28
        targetSdk = 36
        versionCode = setting("SHIPKEY_VERSION_CODE", "1").toInt()
        versionName = "1.0.0"
        // The one domain whose approval links open in this build (it has to name the app in /.well-known/assetlinks.json).
        val domain = setting("SHIPKEY_DOMAIN", "issuer.example.com")
        manifestPlaceholders["shipkeyDomain"] = domain
        buildConfigField("String", "SHIPKEY_DOMAIN", "\"$domain\"")
        buildConfigField("String", "SHIPKEY_DEMO", "\"${setting("SHIPKEY_DEMO")}\"")
        // The Firebase project whose pushes this build receives; empty: none, the app looks for itself every 15 minutes.
        for (name in listOf("FIREBASE_APP_ID", "FIREBASE_API_KEY", "FIREBASE_PROJECT_ID", "FIREBASE_SENDER_ID"))
            buildConfigField("String", name, "\"${setting(name)}\"")
    }

    val keystore = setting("SHIPKEY_KEYSTORE")
    if (keystore.isNotEmpty()) signingConfigs.create("own") {
        storeFile = rootProject.file(keystore)
        storePassword = setting("SHIPKEY_KEYSTORE_PASSWORD")
        keyAlias = setting("SHIPKEY_KEY_ALIAS", "shipkey")
        keyPassword = setting("SHIPKEY_KEYSTORE_PASSWORD")
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("own")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    androidResources.localeFilters += listOf("en", "zh-rCN", "ja")
    testOptions.unitTests.isIncludeAndroidResources = true
    testOptions.unitTests.all { it.systemProperty("roborazzi.test.record", "true") }       // ScreensTest writes its pictures
    packaging.resources.excludes += setOf("META-INF/{AL2.0,LGPL2.1}", "DebugProbesKt.bin", "META-INF/versions/9/OSGI-INF/MANIFEST.MF")
}

dependencies {
    implementation(project(":kit"))
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.process)
    implementation(libs.core.ktx)
    implementation(libs.credentials)
    implementation(libs.credentials.play)
    implementation(libs.biometric)
    implementation(libs.work.runtime)
    implementation(libs.browser)
    implementation(libs.zxing.embedded)
    implementation(libs.firebase.messaging)
    implementation(libs.coroutines.android)
    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
    testImplementation(libs.compose.ui.test)
    debugImplementation(libs.compose.ui.test.manifest)
}
