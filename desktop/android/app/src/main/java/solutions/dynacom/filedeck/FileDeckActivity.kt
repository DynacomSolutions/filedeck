package solutions.dynacom.filedeck

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.FileObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.MotionEvent
import android.view.View
import dev.rune.RuneActivity
import java.io.File

/**
 * The Rune host with system bar icons that follow the effective FileDeck theme.
 *
 * The app can differ from the system theme (Settings has a light/dark switch), so the Rust side
 * writes `filedeck/appearance` ("dark" or "light") under [filesDir] each time the theme it draws
 * changes. This activity reads that file and sets light or dark status and navigation bar icons.
 * Without the file it follows the system night mode.
 *
 * The same folder carries the "All files access" handshake. This activity writes
 * `storage_access` ("granted" or "denied") each time it starts or resumes. The Rust side shows a
 * banner when it reads "denied". The Grant access button creates `request_storage_access`, and
 * this activity then deletes that file and opens the system Settings page for the permission.
 */
class FileDeckActivity : RuneActivity() {
    private val main = Handler(Looper.getMainLooper())
    private var observer: FileObserver? = null

    private val appearanceDir: File
        get() = File(filesDir, "filedeck")

    private val appearanceFile: File
        get() = File(appearanceDir, APPEARANCE_FILE)

    private val storageAccessFile: File
        get() = File(appearanceDir, STORAGE_ACCESS_FILE)

    private val requestFile: File
        get() = File(appearanceDir, REQUEST_STORAGE_ACCESS_FILE)

    private val requestQrFile: File
        get() = File(appearanceDir, REQUEST_QR_SCAN_FILE)

    private val qrResultFile: File
        get() = File(appearanceDir, QR_SCAN_RESULT_FILE)

    private var pendingQrSerial: Long? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        try {
            System.loadLibrary("fd_app")
        } catch (_: UnsatisfiedLinkError) {
            // RuneActivity also loads the library; SecureStore falls back safely if unavailable.
        }
        SecureStore.init(applicationContext)
        super.onCreate(savedInstanceState)
        requestFile.delete()
        requestQrFile.delete()
        qrResultFile.delete()
        publishStorageAccess()
        scheduleBarSync()
    }

    override fun onResume() {
        super.onResume()
        // the user may have changed the permission in Settings while the app was away
        publishStorageAccess()
        scheduleBarSync()
        watchAppearance()
    }

    /**
     * True when the app may read the shared storage. From Android 11 (API 30) the "All files
     * access" setting rules. Below it the runtime READ and WRITE grants rule.
     */
    private fun hasAllFilesAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= 30) {
            Environment.isExternalStorageManager()
        } else {
            checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }

    /** Writes `granted` or `denied` for the Rust side, with a rename so a reader never sees half. */
    private fun publishStorageAccess() {
        try {
            val dir = appearanceDir
            dir.mkdirs()
            val text = if (hasAllFilesAccess()) "granted" else "denied"
            val tmp = File(dir, "$STORAGE_ACCESS_FILE.tmp")
            tmp.writeText(text)
            if (!tmp.renameTo(storageAccessFile)) {
                storageAccessFile.writeText(text)
                tmp.delete()
            }
        } catch (e: Exception) {
            // the banner then stays off: the Rust side treats a missing file as unknown
        }
    }

    /** Opens the system page where the user allows All files access for FileDeck. */
    private fun openStorageAccessSettings() {
        if (Build.VERSION.SDK_INT < 30) {
            // below Android 11 the app asks with the system dialog
            requestPermissions(
                arrayOf(
                    Manifest.permission.READ_EXTERNAL_STORAGE,
                    Manifest.permission.WRITE_EXTERNAL_STORAGE,
                ),
                STORAGE_REQUEST_CODE,
            )
            return
        }
        try {
            startActivity(
                Intent(
                    Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:$packageName"),
                ),
            )
        } catch (e: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            } catch (e2: Exception) {
                // no Settings page can open: the banner stays and the user can try again
            }
        }
    }

    /** Handles the request file that the Rust side creates: delete it, then open Settings. */
    private fun handleStorageRequest() {
        val file = requestFile
        if (file.exists()) {
            file.delete()
            openStorageAccessSettings()
        }
    }

    /** Handles a live QR scan request from Rust: reads its serial and launches [QrScanActivity]. */
    @Suppress("DEPRECATION")
    private fun handleQrScanRequest() {
        val file = requestQrFile
        if (!file.exists()) return
        val serial = try {
            file.readText().trim().toLongOrNull()
        } catch (_: Exception) {
            null
        }
        file.delete()
        if (serial == null) return
        pendingQrSerial = serial
        try {
            startActivityForResult(
                Intent(this, QrScanActivity::class.java),
                QR_SCAN_REQUEST_CODE,
            )
        } catch (_: Exception) {
            pendingQrSerial = null
            publishQrScanResult(
                serial,
                "error",
                "The camera is unavailable. Choose a photo or file to scan a QR code.",
            )
        }
    }

    /** Atomically writes the QR scan reply for Rust to pick up on its next poll. */
    private fun publishQrScanResult(serial: Long, kind: String, payload: String) {
        try {
            val dir = appearanceDir
            dir.mkdirs()
            val text = "$serial\n$kind\n$payload"
            val tmp = File(dir, "$QR_SCAN_RESULT_FILE.tmp")
            tmp.writeText(text)
            if (!tmp.renameTo(qrResultFile)) {
                qrResultFile.writeText(text)
                tmp.delete()
            }
        } catch (_: Exception) {
            // If writing fails, Rust keeps the form usable and the user can retry.
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != QR_SCAN_REQUEST_CODE) return
        val serial = pendingQrSerial ?: return
        pendingQrSerial = null
        if (resultCode == RESULT_OK) {
            when (data?.getStringExtra(QrScanActivity.EXTRA_RESULT_KIND)) {
                QrScanActivity.KIND_CODE -> {
                    val value = data.getStringExtra(QrScanActivity.EXTRA_QR_VALUE) ?: ""
                    publishQrScanResult(serial, "code", value)
                }
                QrScanActivity.KIND_PHOTO -> publishQrScanResult(serial, "photo", "")
                else -> publishQrScanResult(serial, "cancel", "")
            }
        } else {
            publishQrScanResult(serial, "cancel", "")
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == STORAGE_REQUEST_CODE) {
            publishStorageAccess()
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            applyBarIcons()
        }
    }

    override fun onPause() {
        observer?.stopWatching()
        observer = null
        main.removeCallbacksAndMessages(null)
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyBarIcons(newConfig)
        scheduleBarSync()
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        val handled = super.dispatchTouchEvent(ev)
        if (ev.actionMasked == MotionEvent.ACTION_UP) {
            scheduleBarSync()
            // a tap on Grant access or Scan QR creates a request file: act on it at once
            handleStorageRequest()
            handleQrScanRequest()
            main.postDelayed({
                handleStorageRequest()
                handleQrScanRequest()
            }, 200L)
        }
        return handled
    }

    /** Re-checks after the Rust view writes the updated appearance file on fast and slow GPUs. */
    private fun scheduleBarSync() {
        window.decorView.post { applyBarIcons() }
        main.postDelayed({ applyBarIcons() }, 150L)
        main.postDelayed({ applyBarIcons() }, 600L)
    }

    private fun systemDark(config: Configuration = resources.configuration): Boolean =
        (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

    /** True when the app draws the dark theme. */
    private fun effectiveDark(config: Configuration = resources.configuration): Boolean {
        val text = try {
            appearanceFile.readText().trim()
        } catch (e: Exception) {
            null
        }
        return when (text) {
            "dark" -> true
            "light" -> false
            else -> systemDark(config)
        }
    }

    /** Watches the folder: the file is replaced by a rename, so a move-in event marks a change. */
    private fun watchAppearance() {
        observer?.stopWatching()
        val dir = appearanceDir
        dir.mkdirs()
        val mask = FileObserver.CLOSE_WRITE or FileObserver.MOVED_TO or FileObserver.CREATE
        val onFile = { path: String? ->
            when (path) {
                APPEARANCE_FILE -> main.post { applyBarIcons() }
                REQUEST_STORAGE_ACCESS_FILE -> main.post { handleStorageRequest() }
                REQUEST_QR_SCAN_FILE -> main.post { handleQrScanRequest() }
            }
        }
        val next = if (Build.VERSION.SDK_INT >= 29) {
            object : FileObserver(dir, mask) {
                override fun onEvent(event: Int, path: String?) {
                    onFile(path)
                }
            }
        } else {
            @Suppress("DEPRECATION")
            object : FileObserver(dir.path, mask) {
                override fun onEvent(event: Int, path: String?) {
                    onFile(path)
                }
            }
        }
        next.startWatching()
        observer = next
    }

    /** Dark icons on a light page, light icons on a dark page. */
    @Suppress("DEPRECATION")
    private fun applyBarIcons(config: Configuration = resources.configuration) {
        val light = !effectiveDark(config)
        if (Build.VERSION.SDK_INT >= 30) {
            val controller = window.insetsController ?: return
            val mask = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            controller.setSystemBarsAppearance(if (light) mask else 0, mask)
        } else {
            var flags = window.decorView.systemUiVisibility
            flags = if (light) {
                flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            } else {
                flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv() and
                    View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR.inv()
            }
            window.decorView.systemUiVisibility = flags
        }
    }

    private companion object {
        const val APPEARANCE_FILE = "appearance"
        const val STORAGE_ACCESS_FILE = "storage_access"
        const val REQUEST_STORAGE_ACCESS_FILE = "request_storage_access"
        const val REQUEST_QR_SCAN_FILE = "request_qr_scan"
        const val QR_SCAN_RESULT_FILE = "qr_scan_result"
        const val STORAGE_REQUEST_CODE = 4301
        const val QR_SCAN_REQUEST_CODE = 4302
    }
}
