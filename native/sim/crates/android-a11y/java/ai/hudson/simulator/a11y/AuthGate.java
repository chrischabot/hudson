package ai.hudson.simulator.a11y;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

public final class AuthGate {
	public static final int AUTH_DEADLINE_MS = 2000;
	public static final int SECRET_HEX_LEN = 64;

	private AuthGate() {}

	public static byte[] readSecretFromStdin(BufferedReader reader) throws Exception {
		String line = reader.readLine();
		if (line == null) {
			throw new SecurityException("missing stdin secret");
		}
		String trimmed = line.trim();
		if (trimmed.length() != SECRET_HEX_LEN) {
			throw new SecurityException("invalid stdin secret length");
		}
		for (int i = 0; i < trimmed.length(); i++) {
			char c = trimmed.charAt(i);
			boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
			if (!hex) {
				throw new SecurityException("non-hex stdin secret");
			}
		}
		return trimmed.getBytes(StandardCharsets.UTF_8);
	}

	public static boolean verify(byte[] expectedSecret, String provided) {
		if (expectedSecret == null || provided == null) {
			return false;
		}
		byte[] candidate = provided.trim().getBytes(StandardCharsets.UTF_8);
		return MessageDigest.isEqual(expectedSecret, candidate);
	}
}
