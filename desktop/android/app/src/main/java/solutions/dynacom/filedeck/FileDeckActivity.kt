package solutions.dynacom.filedeck

import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.FileObserver
import android.os.Handler
import android.os.Looper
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
 */
class FileDeckActivity : RuneActivity() {
    private val main = Handler(Looper.getMainLooper())
    private var observer: FileObserver? = null

    private val appearanceDir: File
        get() = File(filesDir, "filedeck")

    private val appearanceFile: File
        get() = File(appearanceDir, APPEARANCE_FILE)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        scheduleBarSync()
    }

    override fun onResume() {
        super.onResume()
        scheduleBarSync()
        watchAppearance()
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
        val next = if (Build.VERSION.SDK_INT >= 29) {
            object : FileObserver(dir, mask) {
                override fun onEvent(event: Int, path: String?) {
                    if (path == APPEARANCE_FILE) {
                        main.post { applyBarIcons() }
                    }
                }
            }
        } else {
            @Suppress("DEPRECATION")
            object : FileObserver(dir.path, mask) {
                override fun onEvent(event: Int, path: String?) {
                    if (path == APPEARANCE_FILE) {
                        main.post { applyBarIcons() }
                    }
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
    }
}
