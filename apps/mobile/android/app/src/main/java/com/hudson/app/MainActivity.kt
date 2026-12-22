package com.hudson.app

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.annotation.Keep
import com.getcapacitor.BridgeActivity

@Keep
class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(HudsonDevicePlugin::class.java)
        registerPlugin(HudsonShellPlugin::class.java)
        super.onCreate(savedInstanceState)
        dispatchIncomingIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        dispatchIncomingIntent(intent)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        val shell = getBridge()?.getPlugin("HudsonShell")?.instance as? HudsonShellPlugin
        if (shell != null && event != null && event.isMetaPressed) {
            when (keyCode) {
                KeyEvent.KEYCODE_K -> {
                    shell.emitHardwareKey("command-palette")
                    return true
                }
                KeyEvent.KEYCODE_LEFT_BRACKET -> {
                    shell.emitHardwareKey("prev-item")
                    return true
                }
                KeyEvent.KEYCODE_RIGHT_BRACKET -> {
                    shell.emitHardwareKey("next-item")
                    return true
                }
                KeyEvent.KEYCODE_ENTER -> {
                    shell.emitHardwareKey("submit")
                    return true
                }
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    private fun dispatchIncomingIntent(incoming: Intent?) {
        val shell = getBridge()?.getPlugin("HudsonShell")?.instance as? HudsonShellPlugin ?: return
        val action = incoming?.action
        if (action == Intent.ACTION_SEND && incoming.type == "text/plain") {
            val shared = incoming.getStringExtra(Intent.EXTRA_TEXT)
            if (!shared.isNullOrBlank()) {
                shell.enqueueSharedCapture(shared)
            }
            return
        }
        val uri = incoming?.dataString
        if (!uri.isNullOrBlank() && uri.startsWith("hudson://")) {
            shell.enqueueDeepLink(uri)
        }
    }
}
