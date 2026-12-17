export const pythonEd25519Verifier = `import base64
import hashlib
import sys
from pathlib import Path

P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
SQRT_MINUS_ONE = pow(2, (P - 1) // 4, P)
IDENTITY = (0, 1, 1, 0)

def decode_point(encoded):
    value = int.from_bytes(encoded, "little")
    y = value & (2**255 - 1)
    sign = value >> 255
    if y >= P:
        raise ValueError("noncanonical y")
    y2 = y * y % P
    x2 = (y2 - 1) * pow(D * y2 + 1, P - 2, P) % P
    x = pow(x2, (P + 3) // 8, P)
    if x * x % P != x2:
        x = x * SQRT_MINUS_ONE % P
    if x * x % P != x2 or (x == 0 and sign):
        raise ValueError("invalid point")
    if x % 2 != sign:
        x = P - x
    return (x, y, 1, x * y % P)

def add(left, right):
    x, y, z, t = left
    u, v, w, s = right
    a = (y - x) * (v - u) % P
    b = (y + x) * (v + u) % P
    c = 2 * D * t * s % P
    d = 2 * z * w % P
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % P, g * h % P, f * g % P, e * h % P)

def multiply(point, scalar):
    result = IDENTITY
    while scalar:
        if scalar & 1:
            result = add(result, point)
        point = add(point, point)
        scalar >>= 1
    return result

def equal(left, right):
    x, y, z, _ = left
    u, v, w, _ = right
    return (x * w - u * z) % P == 0 and (y * w - v * z) % P == 0

def verify(key_file, data_file, sig_file):
    lines = key_file.read_bytes().strip().splitlines()
    if lines[:1] != [b"-----BEGIN PUBLIC KEY-----"] or lines[-1:] != [b"-----END PUBLIC KEY-----"]:
        return False
    der = base64.b64decode(b"".join(lines[1:-1]), validate=True)
    if len(der) != 44 or der[:12] != bytes.fromhex("302a300506032b6570032100"):
        return False
    public_key = der[12:]
    signature = sig_file.read_bytes()
    if len(signature) != 64:
        return False
    r_bytes = signature[:32]
    scalar = int.from_bytes(signature[32:], "little")
    if scalar >= L:
        return False
    a, r = decode_point(public_key), decode_point(r_bytes)
    if equal(a, IDENTITY) or not equal(multiply(a, L), IDENTITY):
        return False
    challenge = hashlib.sha512(r_bytes + public_key + data_file.read_bytes()).digest()
    h = int.from_bytes(challenge, "little") % L
    base = decode_point(bytes.fromhex("58" + "66" * 31))
    return equal(multiply(base, scalar), add(r, multiply(a, h)))

try:
    valid = verify(*map(Path, sys.argv[1:]))
except (ValueError, OSError):
    valid = False
sys.exit(0 if valid else 1)`;

export const swiftEd25519Verifier = `import CryptoKit
import Foundation

func verify(key: String, data: String, signature: String) throws -> Bool {
    let pem = try String(contentsOfFile: key, encoding: .utf8)
    let lines = pem.split(whereSeparator: { $0.isNewline })
    let prefix: [UInt8] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]
    guard lines.count >= 3, lines.first == "-----BEGIN PUBLIC KEY-----",
          lines.last == "-----END PUBLIC KEY-----",
          let der = Data(base64Encoded: lines.dropFirst().dropLast().joined()),
          der.count == prefix.count + 32, der.starts(with: prefix) else { return false }
    let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: der.dropFirst(prefix.count))
    return try publicKey.isValidSignature(Data(contentsOf: URL(fileURLWithPath: signature)),
                                          for: Data(contentsOf: URL(fileURLWithPath: data)))
}

let args = CommandLine.arguments
exit((try? verify(key: args[1], data: args[2], signature: args[3])) == true ? 0 : 1)`;
