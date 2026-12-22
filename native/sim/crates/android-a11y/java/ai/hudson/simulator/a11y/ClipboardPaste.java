package ai.hudson.simulator.a11y;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.os.Build;
import android.os.Bundle;
import android.os.PersistableBundle;
import android.view.KeyEvent;
import android.view.accessibility.AccessibilityNodeInfo;

public final class ClipboardPaste {
	private static final int READBACK_POLL_MS = 600;
	private static final int POLL_INTERVAL_MS = 30;

	private ClipboardPaste() {}

	public interface FocusHost {
		AccessibilityNodeInfo findFocusedInput();
		void sendKeyCode(int keyCode, int metaState);
	}

	public static boolean pasteText(ClipboardManager clipboard, FocusHost host, String text) throws Exception {
		ClipData previous = clipboard.hasPrimaryClip() ? clipboard.getPrimaryClip() : null;
		try {
			ClipData clip = ClipData.newPlainText("hudson-sim", text);
			if (Build.VERSION.SDK_INT >= 33) {
				PersistableBundle extras = new PersistableBundle();
				extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
				extras.putBoolean("SUPPRESS_CLIPBOARD_OVERLAY", true);
				clip.getDescription().setExtras(extras);
			}
			clipboard.setPrimaryClip(clip);

			AccessibilityNodeInfo node = host.findFocusedInput();
			if (node != null) {
				try {
					if (node.performAction(AccessibilityNodeInfo.ACTION_PASTE)) {
						if (awaitReadback(host, text)) {
							return true;
						}
					}
				} finally {
					node.recycle();
				}
			}

			host.sendKeyCode(KeyEvent.KEYCODE_PASTE, 0);
			if (awaitReadback(host, text)) {
				return true;
			}

			AccessibilityNodeInfo fallback = host.findFocusedInput();
			if (fallback == null) {
				return false;
			}
			try {
				if (fallback.isPassword()) {
					CharSequence existing = fallback.getText();
					if (existing != null && existing.length() > 0) {
						return false;
					}
				}
				Bundle args = new Bundle();
				args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
				return fallback.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
			} finally {
				fallback.recycle();
			}
		} finally {
			if (previous != null) {
				clipboard.setPrimaryClip(previous);
			} else if (Build.VERSION.SDK_INT >= 28) {
				clipboard.clearPrimaryClip();
			} else {
				clipboard.setPrimaryClip(ClipData.newPlainText("", ""));
			}
		}
	}

	private static boolean awaitReadback(FocusHost host, String expected) throws InterruptedException {
		long deadline = System.currentTimeMillis() + READBACK_POLL_MS;
		while (System.currentTimeMillis() <= deadline) {
			AccessibilityNodeInfo live = host.findFocusedInput();
			if (live != null) {
				try {
					if (!live.isShowingHintText()) {
						CharSequence current = live.getText();
						if (current != null && current.toString().contains(expected)) {
							return true;
						}
					}
				} finally {
					live.recycle();
				}
			}
			Thread.sleep(POLL_INTERVAL_MS);
		}
		return false;
	}
}
