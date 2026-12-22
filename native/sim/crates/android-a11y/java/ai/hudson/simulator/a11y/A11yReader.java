package ai.hudson.simulator.a11y;

import android.graphics.Rect;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONArray;
import org.json.JSONObject;

public final class A11yReader {
	private A11yReader() {}

	public static JSONObject serializeNode(AccessibilityNodeInfo node, float density) throws Exception {
		JSONObject out = new JSONObject();
		Rect bounds = new Rect();
		node.getBoundsInScreen(bounds);

		boolean isPassword = node.isPassword();
		CharSequence rawText = node.getText();
		CharSequence rawDesc = node.getContentDescription();
		CharSequence rawHint = node.getHintText();

		out.put("cls", node.getClassName() != null ? node.getClassName().toString() : "");
		out.put("pkg", node.getPackageName() != null ? node.getPackageName().toString() : "");
		out.put("resId", node.getViewIdResourceName() != null ? node.getViewIdResourceName() : "");
		out.put("password", isPassword);
		out.put("clickable", node.isClickable());
		out.put("enabled", node.isEnabled());
		out.put("focused", node.isFocused());
		out.put("scrollable", node.isScrollable());
		out.put("selected", node.isSelected());
		out.put("checked", node.isChecked());

		// invariant(06-simulators §5.2): password text is redacted at source; only txtLen crosses the socket
		if (isPassword) {
			int len = rawText != null ? rawText.length() : 0;
			out.put("txtLen", len);
		} else {
			if (rawText != null && rawText.length() > 0) {
				out.put("txt", rawText.toString());
			}
			if (rawDesc != null && rawDesc.length() > 0) {
				out.put("desc", rawDesc.toString());
			}
			if (rawHint != null && rawHint.length() > 0) {
				out.put("hint", rawHint.toString());
			}
		}

		float scale = density > 0f ? density : 1.0f;
		JSONObject b = new JSONObject();
		b.put("x", bounds.left / scale);
		b.put("y", bounds.top / scale);
		b.put("w", Math.max(0, bounds.width()) / scale);
		b.put("h", Math.max(0, bounds.height()) / scale);
		out.put("bounds", b);

		JSONArray children = new JSONArray();
		int count = node.getChildCount();
		for (int i = 0; i < count; i++) {
			AccessibilityNodeInfo child = node.getChild(i);
			if (child != null) {
				try {
					children.put(serializeNode(child, scale));
				} finally {
					child.recycle();
				}
			}
		}
		out.put("children", children);
		return out;
	}
}
