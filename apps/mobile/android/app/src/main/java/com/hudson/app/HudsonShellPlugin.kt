package com.hudson.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.HapticFeedbackConstants
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Base64
import androidx.annotation.Keep
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import java.io.File
import java.security.SecureRandom
import java.util.Locale
import java.util.UUID

@Keep
@CapacitorPlugin(
    name = "HudsonShell",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class HudsonShellPlugin : Plugin() {
    companion object {
        private const val CHANNEL_DEFAULT = "hudson.default"
        private const val PREFS_NAME = "hudson_shell_prefs"
        private const val KEY_PUSH_TOKEN = "push_token"
        private const val KEY_PUSH_PREVIEW = "push_preview"
        private const val KEY_BADGE_COUNT = "badge_count"
        private const val CALLBACK_EXPIRY_MS = 600_000L
    }

    private data class CallbackEntry(
        val redirect: String,
        val state: String,
        val expiresAtMs: Long,
        var receivedUrl: String? = null
    )

    private var pendingDeepLink: String? = null
    private var pendingSignInCallback: String? = null
    private val sharedCaptures = ArrayDeque<Pair<String, String>>()
    private val pendingActions = mutableListOf<JSObject>()
    private var speechRecognizer: SpeechRecognizer? = null
    private val pendingCallbacks = mutableMapOf<String, CallbackEntry>()

    override fun load() {
        ensureNotificationChannel()
    }

    private fun prefs() = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun callbackMatches(rawUrl: String, redirect: String, state: String): Boolean {
        val incoming = Uri.parse(rawUrl)
        val expected = Uri.parse(redirect)
        if (incoming.scheme != expected.scheme || incoming.host != expected.host) return false
        if ((incoming.path ?: "") != (expected.path ?: "")) return false
        return incoming.getQueryParameter("state") == state
    }

    fun enqueueDeepLink(url: String) {
        val now = System.currentTimeMillis()
        for ((id, entry) in pendingCallbacks) {
            if (entry.expiresAtMs > now && entry.receivedUrl == null && callbackMatches(url, entry.redirect, entry.state)) {
                entry.receivedUrl = url
                notifyListeners("deepLink", JSObject().apply { put("url", url) })
                return
            }
        }
        val uri = Uri.parse(url)
        if (uri.host == "auth" && uri.getQueryParameter("state") != null) {
            pendingSignInCallback = url
        } else {
            pendingDeepLink = url
        }
        notifyListeners("deepLink", JSObject().apply { put("url", url) })
    }

    fun enqueueSharedCapture(text: String) {
        val id = UUID.randomUUID().toString()
        sharedCaptures.addLast(id to text)
        notifyListeners("sharedCapture", JSObject().apply {
            put("id", id)
            put("text", text)
        })
    }

    fun emitHardwareKey(action: String) {
        notifyListeners("hardwareKey", JSObject().apply { put("action", action) })
    }

    @PluginMethod
    fun openExternal(call: PluginCall) {
        val raw = call.getString("url") ?: run {
            call.reject("Missing url")
            return
        }
        val uri = Uri.parse(raw)
        if (uri.scheme != "http" && uri.scheme != "https") {
            call.reject("External links must use HTTP or HTTPS")
            return
        }
        activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
        call.resolve(JSObject())
    }

    @PluginMethod
    fun saveFile(call: PluginCall) {
        val name = call.getString("name")?.trim()
        val dataBase64 = call.getString("data")
        if (name.isNullOrEmpty() || name.contains("/") || name.contains("\\") || name.contains("\u0000") || dataBase64.isNullOrEmpty()) {
            call.reject("Invalid file to save")
            return
        }
        val payload = try {
            Base64.decode(dataBase64, Base64.DEFAULT)
        } catch (_: IllegalArgumentException) {
            call.reject("Invalid base64 payload")
            return
        }
        val exportsDir = File(context.filesDir, "hudson-exports")
        if (!exportsDir.exists()) exportsDir.mkdirs()
        val target = File(exportsDir, name)
        if (target.canonicalFile.parentFile != exportsDir.canonicalFile) {
            call.reject("Invalid export destination")
            return
        }
        target.writeBytes(payload)
        call.resolve(JSObject().apply {
            put("saved", true)
            put("path", target.absolutePath)
        })
    }

    @PluginMethod
    fun tap(call: PluginCall) {
        activity.runOnUiThread {
            activity.window?.decorView?.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
        }
        call.resolve(JSObject())
    }

    @PluginMethod
    fun takeDeepLink(call: PluginCall) {
        val value = pendingDeepLink ?: pendingSignInCallback?.takeIf { it.startsWith("hudson://") }
        if (value == pendingDeepLink) pendingDeepLink = null else pendingSignInCallback = null
        val out = JSObject()
        if (value != null) out.put("url", value)
        call.resolve(out)
    }

    @PluginMethod
    fun notificationPermission(call: PluginCall) {
        val permission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
            ) "granted" else "denied"
        } else {
            if (NotificationManagerCompat.from(context).areNotificationsEnabled()) "granted" else "denied"
        }
        call.resolve(JSObject().apply { put("permission", permission) })
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissionForAlias("notifications", call, "notificationPermission")
            return
        }
        call.resolve(JSObject().apply { put("permission", "granted") })
    }

    @PluginMethod
    fun openNotificationSettings(call: PluginCall) {
        val intent = Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, context.packageName)
        }
        activity.startActivity(intent)
        call.resolve(JSObject())
    }

    @PluginMethod
    fun showNotification(call: PluginCall) {
        val title = call.getString("title") ?: "Hudson"
        val body = call.getString("body") ?: ""
        val id = (call.getString("id") ?: UUID.randomUUID().toString()).hashCode()
        val badgeCount = prefs().getInt(KEY_BADGE_COUNT, 0)
        val builder = NotificationCompat.Builder(context, CHANNEL_DEFAULT)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(title)
            .setContentText(body)
            .setNumber(badgeCount)
            .setAutoCancel(true)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            NotificationManagerCompat.from(context).notify(id, builder.build())
        }
        call.resolve(JSObject())
    }

    @PluginMethod
    fun withdrawNotification(call: PluginCall) {
        val rawId = call.getString("id")
        if (rawId != null) {
            NotificationManagerCompat.from(context).cancel(rawId.hashCode())
        }
        call.resolve(JSObject())
    }

    @PluginMethod
    fun setBadge(call: PluginCall) {
        val count = maxOf(0, call.getInt("count") ?: 0)
        prefs().edit().putInt(KEY_BADGE_COUNT, count).apply()
        if (count == 0) {
            NotificationManagerCompat.from(context).cancelAll()
        }
        call.resolve(JSObject().apply { put("count", count) })
    }

    @PluginMethod
    fun takeNotificationActions(call: PluginCall) {
        val array = JSArray()
        pendingActions.forEach { array.put(it) }
        pendingActions.clear()
        call.resolve(JSObject().apply { put("actions", array) })
    }

    @PluginMethod
    fun registerPush(call: PluginCall) {
        val store = prefs()
        var token = store.getString(KEY_PUSH_TOKEN, null)
        if (token.isNullOrBlank()) {
            val supplied = call.getString("token")?.takeIf { it.isNotBlank() }
            token = supplied ?: ByteArray(32).let { bytes ->
                SecureRandom().nextBytes(bytes)
                bytes.joinToString("") { "%02x".format(it) }
            }
            store.edit().putString(KEY_PUSH_TOKEN, token).apply()
        }
        notifyListeners("pushToken", JSObject().apply { put("token", token) })
        call.resolve(JSObject().apply {
            put("token", token)
            put("registered", true)
        })
    }

    @PluginMethod
    fun currentPush(call: PluginCall) {
        val token = prefs().getString(KEY_PUSH_TOKEN, null)
        val out = JSObject()
        if (!token.isNullOrBlank()) {
            out.put("token", token)
        }
        call.resolve(out)
    }

    @PluginMethod
    fun unregisterPush(call: PluginCall) {
        prefs().edit().remove(KEY_PUSH_TOKEN).apply()
        call.resolve(JSObject())
    }

    @PluginMethod
    fun setPushPreview(call: PluginCall) {
        val level = call.getString("level")
        if (level != "private" && level != "title" && level != "full") {
            call.reject("Invalid notification preview level")
            return
        }
        prefs().edit().putString(KEY_PUSH_PREVIEW, level).apply()
        call.resolve(JSObject())
    }

    @PluginMethod
    fun sharedCapture(call: PluginCall) {
        val first = sharedCaptures.firstOrNull()
        val out = JSObject()
        if (first != null) {
            out.put("id", first.first)
            out.put("text", first.second)
        }
        call.resolve(out)
    }

    @PluginMethod
    fun acknowledgeCapture(call: PluginCall) {
        val id = call.getString("id")
        if (id != null) {
            sharedCaptures.removeAll { it.first == id }
        }
        call.resolve(JSObject())
    }

    @PluginMethod
    fun listenForCallback(call: PluginCall) {
        val redirect = call.getString("redirect")?.takeIf { it.isNotEmpty() } ?: run {
            call.reject("Invalid callback parameters")
            return
        }
        val state = call.getString("state")?.takeIf { it.isNotEmpty() } ?: run {
            call.reject("Invalid callback parameters")
            return
        }
        val id = UUID.randomUUID().toString()
        pendingCallbacks[id] = CallbackEntry(
            redirect = redirect,
            state = state,
            expiresAtMs = System.currentTimeMillis() + CALLBACK_EXPIRY_MS
        )
        call.resolve(JSObject().apply { put("id", id) })
    }

    @PluginMethod
    fun receiveCallback(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotEmpty() } ?: run {
            call.reject("Invalid callback reference")
            return
        }
        val now = System.currentTimeMillis()
        val entry = pendingCallbacks[id]
        if (entry == null || entry.expiresAtMs <= now) {
            pendingCallbacks.remove(id)
            call.reject("Callback listener expired or unavailable")
            return
        }
        val matched = entry.receivedUrl
        if (matched != null) {
            pendingCallbacks.remove(id)
            call.resolve(JSObject().apply { put("url", matched) })
            return
        }
        val buffered = pendingSignInCallback
        if (buffered != null && callbackMatches(buffered, entry.redirect, entry.state)) {
            pendingSignInCallback = null
            pendingCallbacks.remove(id)
            call.resolve(JSObject().apply { put("url", buffered) })
            return
        }
        call.resolve(JSObject())
    }

    @PluginMethod
    fun closeCallback(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotEmpty() } ?: run {
            call.reject("Invalid callback reference")
            return
        }
        pendingCallbacks.remove(id)
        call.resolve(JSObject())
    }

    @PluginMethod
    fun startDictation(call: PluginCall) {
        val onDeviceOnly = call.getBoolean("onDeviceOnly") ?: true
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissionForAlias("microphone", call, "startDictation")
            return
        }
        activity.runOnUiThread {
            if (!SpeechRecognizer.isRecognitionAvailable(context)) {
                call.reject("Speech recognition is not available on this device")
                return@runOnUiThread
            }
            speechRecognizer?.destroy()
            val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
            speechRecognizer = recognizer
            recognizer.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onEvent(eventType: Int, params: Bundle?) {}

                override fun onPartialResults(partialResults: Bundle?) {
                    val matches = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val transcript = matches?.firstOrNull().orEmpty()
                    if (transcript.isNotEmpty()) {
                        notifyListeners("dictationResult", JSObject().apply {
                            put("text", transcript)
                            put("isFinal", false)
                        })
                    }
                }

                override fun onResults(results: Bundle?) {
                    val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val transcript = matches?.firstOrNull().orEmpty()
                    notifyListeners("dictationResult", JSObject().apply {
                        put("text", transcript)
                        put("isFinal", true)
                    })
                }

                override fun onError(error: Int) {
                    notifyListeners("dictationResult", JSObject().apply {
                        put("text", "")
                        put("isFinal", true)
                        put("error", "SpeechRecognizer error $error")
                    })
                }
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(
                    RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                    RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
                )
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, call.getString("locale") ?: Locale.getDefault().toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, onDeviceOnly)
            }
            recognizer.startListening(intent)
            call.resolve(JSObject().apply {
                put("started", true)
                put("onDeviceOnly", onDeviceOnly)
            })
        }
    }

    @PluginMethod
    fun stopDictation(call: PluginCall) {
        val cancel = call.getBoolean("cancel") ?: false
        activity.runOnUiThread {
            if (cancel) {
                speechRecognizer?.cancel()
            } else {
                speechRecognizer?.stopListening()
            }
            speechRecognizer?.destroy()
            speechRecognizer = null
            call.resolve(JSObject().apply {
                put("stopped", true)
                put("cancelled", cancel)
            })
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                CHANNEL_DEFAULT,
                "Hudson Attention",
                NotificationManager.IMPORTANCE_HIGH
            )
            manager.createNotificationChannel(channel)
        }
    }
}
