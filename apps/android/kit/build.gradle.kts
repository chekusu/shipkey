plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

kotlin { jvmToolchain(21) }
java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
kotlin.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)

dependencies {
    api(libs.serialization.json)
    api(libs.coroutines.core)
    implementation(libs.okhttp)
    testImplementation(libs.junit)
}

tasks.test {
    // A running shipkey-node to test the client against (README.md, "Test it").
    listOf("SHIPKEY_NODE_URL", "SHIPKEY_NODE_HOST", "SHIPKEY_NODE_CODE").forEach { inputs.property(it, System.getenv(it) ?: "") }
    testLogging { events("failed", "skipped"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
