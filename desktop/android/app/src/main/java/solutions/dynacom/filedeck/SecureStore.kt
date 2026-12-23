package solutions.dynacom.filedeck

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android Keystore-backed secret store exposed to the Rust `fd-keystore` crate over JNI.
 *
 * Uses a hardware-backed (where supported) AES-256-GCM key in `AndroidKeyStore` to seal each
 * credential before saving it into private `SharedPreferences`.
 */
object SecureStore {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "filedeck_secret_store_v1"
    private const val PREFS_NAME = "filedeck_secure_store"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_IV_BYTES = 12
    private const val GCM_TAG_BITS = 128

    @Volatile
    private var appContext: Context? = null

    private val lock = Any()

    @JvmStatic
    fun init(context: Context) {
        appContext = context.applicationContext
        try {
            nativeInit()
        } catch (_: UnsatisfiedLinkError) {
            // Native library not loaded yet; Rust falls back cleanly if uninitialised.
        }
    }

    @JvmStatic
    private external fun nativeInit()

    private fun prefs(): SharedPreferences? =
        appContext?.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) {
            return existing
        }
        val keyGenerator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            ANDROID_KEYSTORE,
        )
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }

    @JvmStatic
    fun set(key: String, value: String): Boolean {
        val sp = prefs() ?: return false
        return synchronized(lock) {
            try {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
                val iv = cipher.iv
                val encrypted = cipher.doFinal(value.toByteArray(StandardCharsets.UTF_8))
                val combined = ByteArray(iv.size + encrypted.size)
                System.arraycopy(iv, 0, combined, 0, iv.size)
                System.arraycopy(encrypted, 0, combined, iv.size, encrypted.size)
                val encoded = Base64.encodeToString(combined, Base64.NO_WRAP)
                sp.edit().putString(key, encoded).commit()
            } catch (_: Exception) {
                false
            }
        }
    }

    @JvmStatic
    fun get(key: String): String? {
        val sp = prefs() ?: return null
        return synchronized(lock) {
            try {
                val encoded = sp.getString(key, null) ?: return@synchronized null
                val combined = Base64.decode(encoded, Base64.NO_WRAP)
                if (combined.size <= GCM_IV_BYTES) {
                    return@synchronized null
                }
                val iv = combined.copyOfRange(0, GCM_IV_BYTES)
                val ciphertext = combined.copyOfRange(GCM_IV_BYTES, combined.size)
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(
                    Cipher.DECRYPT_MODE,
                    getOrCreateKey(),
                    GCMParameterSpec(GCM_TAG_BITS, iv),
                )
                val plaintext = cipher.doFinal(ciphertext)
                String(plaintext, StandardCharsets.UTF_8)
            } catch (_: Exception) {
                null
            }
        }
    }

    @JvmStatic
    fun delete(key: String): Boolean {
        val sp = prefs() ?: return false
        return synchronized(lock) {
            try {
                sp.edit().remove(key).commit()
            } catch (_: Exception) {
                false
            }
        }
    }
}
