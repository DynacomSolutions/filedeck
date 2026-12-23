package solutions.dynacom.filedeck

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Size
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Full-screen live camera QR scanner for adding a FileDeck server or device.
 *
 * Uses Android's Camera2 API with a YUV_420_888 [ImageReader] and ZXing's [QRCodeReader],
 * with a fallback button to pick a QR image from the photo library.
 */
class QrScanActivity : Activity(), SurfaceHolder.Callback {
    private val main = Handler(Looper.getMainLooper())
    private val finished = AtomicBoolean(false)
    private val qrReader = QRCodeReader()
    private val decodeHints = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to true,
    )

    private lateinit var surfaceView: SurfaceView
    private lateinit var statusLabel: TextView

    private var cameraThread: HandlerThread? = null
    private var cameraHandler: Handler? = null
    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var surfaceReady = false
    private var resumed = false
    private var cameraOpening = false
    private val cameraSessionSeq = AtomicLong(0L)
    private var lastDecodeMs = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildContentView())
    }

    private fun buildContentView(): View {
        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }

        surfaceView = SurfaceView(this).apply {
            holder.addCallback(this@QrScanActivity)
        }
        root.addView(
            surfaceView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )

        val density = resources.displayMetrics.density
        val dp = { value: Int -> (value * density).toInt() }

        // Viewfinder reticle
        val reticle = View(this).apply {
            background = GradientDrawable().apply {
                setColor(Color.TRANSPARENT)
                setStroke(dp(3), Color.parseColor("#4F8CFF"))
                cornerRadius = dp(16).toFloat()
            }
        }
        root.addView(
            reticle,
            FrameLayout.LayoutParams(dp(240), dp(240), Gravity.CENTER),
        )

        // Top prompt banner
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#B30C0C0E"))
            setPadding(dp(20), dp(48), dp(20), dp(16))
        }
        val title = TextView(this).apply {
            text = "Scan QR code"
            setTextColor(Color.WHITE)
            textSize = 18f
            gravity = Gravity.CENTER
        }
        statusLabel = TextView(this).apply {
            text = "Point the camera at a FileDeck server or device QR code"
            setTextColor(Color.parseColor("#D1D5DB"))
            textSize = 14f
            gravity = Gravity.CENTER
            setPadding(0, dp(6), 0, 0)
        }
        topBar.addView(title)
        topBar.addView(statusLabel)
        root.addView(
            topBar,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            ),
        )

        // Bottom actions: Choose photo fallback + Cancel
        val bottomBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#B30C0C0E"))
            setPadding(dp(16), dp(16), dp(16), dp(36))
        }
        val photoBtn = Button(this).apply {
            text = "Choose photo"
            isAllCaps = false
            setOnClickListener { finishWithResult(KIND_PHOTO, null) }
        }
        val cancelBtn = Button(this).apply {
            text = "Cancel"
            isAllCaps = false
            setOnClickListener { finishCancelled() }
        }
        val btnParams = LinearLayout.LayoutParams(
            0,
            LinearLayout.LayoutParams.WRAP_CONTENT,
            1f,
        ).apply {
            marginStart = dp(6)
            marginEnd = dp(6)
        }
        bottomBar.addView(photoBtn, btnParams)
        bottomBar.addView(cancelBtn, btnParams)
        root.addView(
            bottomBar,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            ),
        )

        return root
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        startCameraThread()
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            if (surfaceReady) {
                openCamera()
            }
        } else {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA_PERMISSION_CODE)
        }
    }

    override fun onPause() {
        resumed = false
        closeCamera()
        stopCameraThread()
        super.onPause()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != CAMERA_PERMISSION_CODE) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            if (resumed && surfaceReady) {
                startCameraThread()
                openCamera()
            }
        } else {
            statusLabel.text = "Camera access denied. Tap Choose photo to scan an image instead."
        }
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceReady = true
        if (resumed && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startCameraThread()
            openCamera()
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        // Preview adapts to the surface automatically.
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceReady = false
        closeCamera()
    }

    private fun startCameraThread() {
        if (cameraThread != null) return
        val thread = HandlerThread("filedeck-qr-camera").also { it.start() }
        cameraThread = thread
        cameraHandler = Handler(thread.looper)
    }

    private fun stopCameraThread() {
        cameraThread?.quitSafely()
        try {
            cameraThread?.join(500)
        } catch (_: InterruptedException) {
        }
        cameraThread = null
        cameraHandler = null
    }

    private fun pickCameraId(manager: CameraManager): String? {
        val ids = manager.cameraIdList
        for (id in ids) {
            val facing = manager.getCameraCharacteristics(id)
                .get(CameraCharacteristics.LENS_FACING)
            if (facing == CameraCharacteristics.LENS_FACING_BACK) {
                return id
            }
        }
        return ids.firstOrNull()
    }

    private fun chooseSize(manager: CameraManager, cameraId: String): Size {
        val map = manager.getCameraCharacteristics(cameraId)
            .get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
        val sizes = map?.getOutputSizes(ImageFormat.YUV_420_888) ?: emptyArray()
        return sizes
            .filter { it.width in 640..1920 && it.height in 480..1080 }
            .minByOrNull { kotlin.math.abs(it.width - 1280) + kotlin.math.abs(it.height - 720) }
            ?: sizes.firstOrNull()
            ?: Size(1280, 720)
    }

    private fun openCamera() {
        if (!resumed || !surfaceReady || cameraDevice != null || cameraOpening || finished.get()) return
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        val handler = cameraHandler ?: run {
            startCameraThread()
            cameraHandler
        } ?: return
        val manager = getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        val cameraId = manager?.let { pickCameraId(it) }
        if (manager == null || cameraId == null) {
            statusLabel.text = "No camera available. Tap Choose photo to scan an image."
            return
        }
        val seq = cameraSessionSeq.incrementAndGet()
        cameraOpening = true
        val size = chooseSize(manager, cameraId)
        val reader = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 2)
        reader.setOnImageAvailableListener({ ir ->
            val image = ir.acquireLatestImage() ?: return@setOnImageAvailableListener
            try {
                tryDecodeFrame(image)
            } finally {
                image.close()
            }
        }, handler)
        imageReader = reader

        try {
            manager.openCamera(
                cameraId,
                object : CameraDevice.StateCallback() {
                    override fun onOpened(camera: CameraDevice) {
                        if (finished.get() || !resumed || seq != cameraSessionSeq.get()) {
                            camera.close()
                            reader.close()
                            return
                        }
                        cameraOpening = false
                        cameraDevice = camera
                        startPreview(camera, reader, seq)
                    }

                    override fun onDisconnected(camera: CameraDevice) {
                        camera.close()
                        if (seq == cameraSessionSeq.get()) {
                            cameraOpening = false
                            cameraDevice = null
                        }
                    }

                    override fun onError(camera: CameraDevice, error: Int) {
                        camera.close()
                        if (seq == cameraSessionSeq.get()) {
                            cameraOpening = false
                            cameraDevice = null
                            reader.close()
                            if (imageReader === reader) {
                                imageReader = null
                            }
                            main.post {
                                statusLabel.text = "Could not start the camera. Tap Choose photo instead."
                            }
                        }
                    }
                },
                handler,
            )
        } catch (_: SecurityException) {
            cameraOpening = false
            reader.close()
            if (imageReader === reader) imageReader = null
            statusLabel.text = "Camera access denied. Tap Choose photo instead."
        } catch (_: Exception) {
            cameraOpening = false
            reader.close()
            if (imageReader === reader) imageReader = null
            statusLabel.text = "Camera unavailable. Tap Choose photo instead."
        }
    }

    private fun startPreview(camera: CameraDevice, reader: ImageReader, seq: Long) {
        if (finished.get() || !resumed || seq != cameraSessionSeq.get()) {
            camera.close()
            return
        }
        val previewSurface = surfaceView.holder.surface
        if (!previewSurface.isValid) return
        val handler = cameraHandler ?: return
        try {
            val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(previewSurface)
                addTarget(reader.surface)
                set(
                    CaptureRequest.CONTROL_AF_MODE,
                    CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE,
                )
            }
            @Suppress("DEPRECATION")
            camera.createCaptureSession(
                listOf(previewSurface, reader.surface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        if (finished.get() || !resumed || seq != cameraSessionSeq.get() || cameraDevice == null) {
                            session.close()
                            return
                        }
                        captureSession = session
                        try {
                            session.setRepeatingRequest(request.build(), null, handler)
                        } catch (_: Exception) {
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        main.post {
                            statusLabel.text = "Could not start camera preview. Tap Choose photo instead."
                        }
                    }
                },
                handler,
            )
        } catch (_: Exception) {
            main.post {
                statusLabel.text = "Could not start camera preview. Tap Choose photo instead."
            }
        }
    }

    private fun tryDecodeFrame(image: Image) {
        if (finished.get()) return
        val now = System.currentTimeMillis()
        if (now - lastDecodeMs < DECODE_INTERVAL_MS) return
        lastDecodeMs = now

        val yPlane = image.planes.firstOrNull() ?: return
        val width = image.width
        val height = image.height
        val rowStride = yPlane.rowStride
        val buffer = yPlane.buffer
        val data = ByteArray(width * height)
        if (rowStride == width) {
            buffer.get(data, 0, data.size)
        } else {
            val row = ByteArray(rowStride)
            for (y in 0 until height) {
                val remaining = buffer.remaining()
                if (remaining < width) break
                val toRead = minOf(rowStride, remaining)
                buffer.get(row, 0, toRead)
                System.arraycopy(row, 0, data, y * width, width)
            }
        }

        val source = PlanarYUVLuminanceSource(
            data,
            width,
            height,
            0,
            0,
            width,
            height,
            false,
        )
        val bitmap = BinaryBitmap(HybridBinarizer(source))
        try {
            val result = qrReader.decode(bitmap, decodeHints)
            val text = result.text
            if (!text.isNullOrBlank()) {
                main.post { finishWithResult(KIND_CODE, text) }
            }
        } catch (_: NotFoundException) {
            // No QR code in this frame.
        } catch (_: Exception) {
            // Ignore malformed candidate frames and continue scanning.
        } finally {
            qrReader.reset()
        }
    }

    private fun closeCamera() {
        cameraSessionSeq.incrementAndGet()
        cameraOpening = false
        try {
            captureSession?.close()
        } catch (_: Exception) {
        }
        captureSession = null
        try {
            cameraDevice?.close()
        } catch (_: Exception) {
        }
        cameraDevice = null
        try {
            imageReader?.close()
        } catch (_: Exception) {
        }
        imageReader = null
    }

    private fun finishWithResult(kind: String, value: String?) {
        if (!finished.compareAndSet(false, true)) return
        val data = Intent().apply {
            putExtra(EXTRA_RESULT_KIND, kind)
            if (value != null) {
                putExtra(EXTRA_QR_VALUE, value)
            }
        }
        setResult(RESULT_OK, data)
        finish()
    }

    private fun finishCancelled() {
        if (!finished.compareAndSet(false, true)) return
        setResult(RESULT_CANCELED)
        finish()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        finishCancelled()
    }

    companion object {
        const val EXTRA_RESULT_KIND = "result_kind"
        const val EXTRA_QR_VALUE = "qr_value"
        const val KIND_CODE = "code"
        const val KIND_PHOTO = "photo"
        private const val CAMERA_PERMISSION_CODE = 4302
        private const val DECODE_INTERVAL_MS = 120L
    }
}
