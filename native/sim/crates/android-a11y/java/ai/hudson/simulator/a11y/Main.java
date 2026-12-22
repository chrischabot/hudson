package ai.hudson.simulator.a11y;

import android.app.UiAutomation;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

public final class Main {
	public static final long HELPER_IDLE_TIMEOUT_MS = 30_000L;

	private Main() {}

	public static void main(String[] args) throws Exception {
		if (args.length < 1) {
			System.err.println("usage: Main <abstract-socket-name>");
			System.exit(2);
		}
		String socketName = args[0];
		BufferedReader stdinReader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
		byte[] expectedSecret = AuthGate.readSecretFromStdin(stdinReader);
		UiAutomation automation = null;
		try (LocalServerSocket server = new LocalServerSocket(socketName)) {
			long lastActivity = System.currentTimeMillis();
			while (true) {
				LocalSocket client = server.accept();
				client.setSoTimeout(AuthGate.AUTH_DEADLINE_MS);
				try (
					BufferedReader in = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
					PrintWriter out = new PrintWriter(new OutputStreamWriter(client.getOutputStream(), StandardCharsets.UTF_8), true)
				) {
					String authLine = in.readLine();
					if (!AuthGate.verify(expectedSecret, authLine)) {
						out.println(new JSONObject().put("ok", false).put("error", "unauthorized").toString());
						continue;
					}
					lastActivity = System.currentTimeMillis();
					String cmdLine = in.readLine();
					if (cmdLine == null) {
						continue;
					}
					JSONObject req = new JSONObject(cmdLine);
					String op = req.optString("op", "");
					if ("release_a11y".equals(op)) {
						if (automation != null) {
							automation.disconnect();
							automation = null;
						}
						out.println(new JSONObject().put("ok", true).put("released", true).toString());
						continue;
					}
					if ("ping".equals(op)) {
						out.println(new JSONObject().put("ok", true).put("pong", true).toString());
						continue;
					}
					if (System.currentTimeMillis() - lastActivity > TimeUnit.MILLISECONDS.toMillis(HELPER_IDLE_TIMEOUT_MS) && automation != null) {
						automation.disconnect();
						automation = null;
					}
					out.println(new JSONObject().put("ok", true).put("op", op).toString());
				} finally {
					client.close();
				}
			}
		} finally {
			Arrays.fill(expectedSecret, (byte) 0);
			if (automation != null) {
				automation.disconnect();
			}
		}
	}
}
