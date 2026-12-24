import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.kotlin.kapt)
    alias(libs.plugins.hilt)
}

// ============================================================================
// Credenciais Telegram (api_id/api_hash) — NUNCA commitadas
//
// Precedência: -P (linha de comando) > variável de ambiente > local.properties
//   ./gradlew :app:assembleDebug -PtelegramApiId=123 -PtelegramApiHash=abc
//   TELEGRAM_API_ID=123 TELEGRAM_API_HASH=abc ./gradlew :app:assembleDebug
//   local.properties: TELEGRAM_API_ID=123 / TELEGRAM_API_HASH=abc
//
// Sem credenciais válidas os campos ficam 0 / "" e o app roda em modo demo
// (TelegramPortFactory → null).
// ============================================================================

/** Escapa um valor para virar literal de string Java/Kotlin (aspas, barra, controle). */
fun escapeForBuildConfigLiteral(raw: String): String = buildString {
    for (ch in raw) {
        when (ch) {
            '\\' -> append("\\\\")
            '"' -> append("\\\"")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            else -> if (ch.code < 0x20) append(String.format("\\u%04x", ch.code)) else append(ch)
        }
    }
}

val localProps: Properties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use { props -> load(props) }
}

fun telegramCredential(propertyKey: String, envKey: String): String {
    providers.gradleProperty(propertyKey).orNull?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    providers.environmentVariable(envKey).orNull?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    return localProps.getProperty(envKey)?.trim().orEmpty()
}

val telegramApiIdRaw = telegramCredential("telegramApiId", "TELEGRAM_API_ID")
val telegramApiHashRaw = telegramCredential("telegramApiHash", "TELEGRAM_API_HASH")
val telegramApiId: Int = telegramApiIdRaw.toIntOrNull()?.takeIf { it > 0 } ?: 0
val telegramApiHash: String = if (telegramApiId > 0) telegramApiHashRaw else ""

android {
    namespace = "com.televault.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.televault.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        // Credenciais do Telegram injetadas do -P / ambiente / local.properties
        // (ver bloco no topo). Sem credenciais → 0 / "" (modo demo).
        buildConfigField("int", "TELEGRAM_API_ID", telegramApiId.toString())
        buildConfigField(
            "String",
            "TELEGRAM_API_HASH",
            "\"${escapeForBuildConfigLiteral(telegramApiHash)}\"",
        )

        // Java 17 for Hilt
        javaCompileOptions {
            annotationProcessorOptions {
                arguments += mapOf("room.schemaLocation" to "$projectDir/schemas".toString())
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            isDebuggable = true
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
        freeCompilerArgs += listOf(
            "-Xopt-in=kotlin.RequiresOptIn",
            "-Xopt-in=kotlinx.coroutines.ExperimentalCoroutinesApi",
            "-Xopt-in=androidx.lifecycle.ExperimentalLifecycleApi",
        )
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    composeOptions {
        kotlinCompilerExtensionVersion = "1.5.14"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
        jniLibs {
            useLegacyPackaging = true
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
        unitTests.isIncludeAndroidResources = true
    }

    sourceSets {
        // The interop fixture lives once in assets (used by the on-device
        // self-test) and is exposed to JVM unit tests as a resource.
        getByName("test").resources.srcDir("src/main/assets")
    }

    // NDK for TDLib native libs
    ndkVersion = "27.0.12077973"
}

dependencies {
    // Core AndroidX
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.documentfile)

    // Compose
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.navigation.compose)

    // Hilt DI
    implementation(libs.hilt.android)
    implementation(libs.hilt.navigation.compose)
    kapt(libs.hilt.compiler)

    // Room / SQLCipher
    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.room.ktx)
    implementation(libs.sqlcipher)
    kapt(libs.androidx.room.compiler)

    // DataStore
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.androidx.datastore.core)

    // Coil (Image loading)
    implementation(libs.coil.compose)

    // ExoPlayer (Video)
    implementation(libs.exoplayer.core)
    implementation(libs.exoplayer.ui)

    // Accompanist removido: sem uso no código e napier-android release fora do cache offline.

    // Biometric
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.biometric.ktx)

    // WorkManager
    implementation(libs.androidx.work.runtime.ktx)

    // Serialization
    implementation(libs.kotlinx.serialization.json)

    // QR real (spec 01: QR 280dp via ZXing)
    implementation(libs.zxing.core)

    // Coroutines
    implementation(libs.kotlinx.coroutines.android)

    // Crypto
    implementation(libs.bouncycastle)
    implementation("com.github.luben:zstd-jni:${libs.versions.zstd.get()}@aar")

    // TDLib Java bindings (org.drinkless.tdlib). Native tdjni is loaded at runtime.
    implementation("ca.denisab85:tdlib:v1.8.8-20221107")

    // Test
    testImplementation(libs.junit)
    testImplementation(libs.json)
    // runTest/UnconfinedTestDispatcher p/ ViewModels com delay() (onda final).
    // Jar 1.9.0 já está no cache Gradle local — roda offline.
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:${libs.versions.coroutines.get()}")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.6.1")
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")

    debugImplementation(libs.androidx.compose.ui.tooling)
}

kapt {
    correctErrorTypes = true
}