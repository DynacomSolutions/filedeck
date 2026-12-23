import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val appVersionName = providers.environmentVariable("FILEDECK_VERSION_NAME").orElse("0.10.0").get()
val appVersionCode = providers.environmentVariable("FILEDECK_VERSION_CODE").orElse("100").get().toInt()

android {
    namespace = "solutions.dynacom.filedeck"
    compileSdk = 36

    defaultConfig {
        applicationId = "solutions.dynacom.filedeck"
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
    }

    signingConfigs {
        val ksPath = System.getenv("FILEDECK_UPLOAD_KEYSTORE_PATH")
        if (!ksPath.isNullOrBlank() && File(ksPath).exists()) {
            create("release") {
                storeFile = File(ksPath)
                storePassword = System.getenv("FILEDECK_UPLOAD_STORE_PASSWORD") ?: ""
                keyAlias = System.getenv("FILEDECK_UPLOAD_KEY_ALIAS") ?: ""
                keyPassword = System.getenv("FILEDECK_UPLOAD_KEY_PASSWORD") ?: ""
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    sourceSets {
        getByName("main") {
            jniLibs.srcDirs("src/main/jniLibs")
            java.srcDirs("src/main/java", "src/main/rune-java")
        }
    }
}

dependencies {
    implementation("com.google.zxing:core:3.5.3")
}
