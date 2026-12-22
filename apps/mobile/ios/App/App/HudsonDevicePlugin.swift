import Capacitor
import CryptoKit
import Foundation
import Security

enum HudsonDeviceKeyError: Error, Sendable {
    case invalidInput
    case generationChanged
    case alreadyEnrolled
    case keychainFailure(OSStatus)
    case cryptoFailure
}

struct HudsonDeviceAccountRecord: Codable, Sendable {
    let account: String
    let principal: String
    let origin: String
    let name: String
}

private struct HudsonDeviceKeychainState: Codable, Sendable {
    let generation: UUID
    let signingKey: Data
    let exchangeKey: Data
    let noiseKey: Data
    let hardwareBacked: Bool?
    var account: HudsonDeviceAccountRecord?
}

@objc(HudsonDevicePlugin)
final class HudsonDevicePlugin: CAPPlugin, CAPBridgedPlugin, @unchecked Sendable {
    let identifier = "HudsonDevicePlugin"
    let jsName = "HudsonDevice"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "commit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "publicKeys", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sign", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "agreeNoise", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pairingWelcome", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "validateDirectory", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openDirectoryKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openHostObject", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAccountAttention", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openThreadObject", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "rememberPushThread", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forgetPushThread", returnType: CAPPluginReturnPromise)
    ]

    private static let keychainService = "com.hudson.mobile.device"
    private static let pushThreadService = "com.hudson.mobile.push-thread-v1"
    private static let sharedAccessGroup = "group.com.hudson.mobile"
    private static let hpkePairingWelcomeLabel = "hudson/pairing-welcome/v1"
    private static let hpkeDirectoryKeyLabel = "hudson/dirkey/v1"
    private static let hpkeDirectoryShellKeyLabel = "hudson/directory-key/v1"
    private static let hpkeHostAccountKeyLabel = "hudson/host-account-key/v1"
    private static let hpkeAccountAttentionLabel = "hudson/attention/v1"
    private static let hpkeThreadKeyLabel = "hudson/threadkey/v1"

    private let operationsQueue = DispatchQueue(label: "com.hudson.mobile.device")

    @objc func state(_ call: CAPPluginCall) {
        execute(call) {
            guard let record = try self.readState() else { return [:] }
            var output: [String: Any] = [
                "generation": record.generation.uuidString,
                "hardwareBacked": record.hardwareBacked ?? false
            ]
            if let account = record.account {
                output["account"] = try Self.encodeDictionary(account)
            }
            return output
        }
    }

    @objc func prepare(_ call: CAPPluginCall) {
        execute(call) {
            if let existing = try self.readState(), existing.account != nil {
                throw HudsonDeviceKeyError.alreadyEnrolled
            }
            let signingBytes: Data
            let hardwareBacked: Bool
            if SecureEnclave.isAvailable,
               let enclaveKey = try? SecureEnclave.P256.Signing.PrivateKey() {
                signingBytes = enclaveKey.dataRepresentation
                hardwareBacked = true
            } else {
                signingBytes = P256.Signing.PrivateKey().rawRepresentation
                hardwareBacked = false
            }
            let exchange = P256.KeyAgreement.PrivateKey()
            let noise = Curve25519.KeyAgreement.PrivateKey()
            let record = HudsonDeviceKeychainState(
                generation: UUID(),
                signingKey: signingBytes,
                exchangeKey: exchange.rawRepresentation,
                noiseKey: noise.rawRepresentation,
                hardwareBacked: hardwareBacked,
                account: nil
            )
            try self.writeState(record)
            return [
                "generation": record.generation.uuidString,
                "hardwareBacked": hardwareBacked
            ]
        }
    }

    @objc func commit(_ call: CAPPluginCall) {
        execute(call) {
            let generation = try Self.requireGeneration(call)
            var record = try self.requireState(generation: generation)
            let account = try Self.decodeObject(HudsonDeviceAccountRecord.self, call, "account")
            guard account.account.hasPrefix("acct_"),
                  account.principal.hasPrefix("p_"),
                  let origin = URLComponents(string: account.origin),
                  origin.scheme == "https",
                  origin.host != nil,
                  origin.user == nil,
                  origin.password == nil,
                  origin.path.isEmpty,
                  origin.query == nil,
                  origin.fragment == nil,
                  !account.name.isEmpty,
                  account.name.count <= 80 else {
                throw HudsonDeviceKeyError.invalidInput
            }
            record.account = account
            try self.writeState(record)
            return [:]
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        execute(call) {
            let generation = try Self.requireGeneration(call)
            guard try self.readState() != nil else { return [:] }
            _ = try self.requireState(generation: generation)
            try HudsonSharedCaptureRecord.eraseAll()
            self.deleteKeychainService(Self.pushThreadService, account: nil)
            self.deleteKeychainService(Self.keychainService, account: "primary")
            Task { @MainActor in
                HudsonShellPlugin.eraseNotificationHistory()
            }
            return [:]
        }
    }

    @objc func publicKeys(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let signingRaw = try self.signingPublicRaw(record: record)
            let exchange = try P256.KeyAgreement.PrivateKey(rawRepresentation: record.exchangeKey)
            let noise = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: record.noiseKey)
            return [
                "sig": Self.p256Point(signingRaw),
                "kx": Self.p256Point(exchange.publicKey.rawRepresentation),
                "nx": Self.base64Url(noise.publicKey.rawRepresentation),
                "hardwareBacked": record.hardwareBacked ?? false
            ]
        }
    }

    @objc func sign(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let payload = try Self.decodeBytes(call, "bytes")
            let signature = try self.signPayload(record: record, payload: payload)
            return ["bytes": signature.base64EncodedString()]
        }
    }

    private func signingPublicRaw(record: HudsonDeviceKeychainState) throws -> Data {
        if record.hardwareBacked == true {
            let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: record.signingKey)
            return key.publicKey.rawRepresentation
        }
        let key = try P256.Signing.PrivateKey(rawRepresentation: record.signingKey)
        return key.publicKey.rawRepresentation
    }

    private func signPayload(record: HudsonDeviceKeychainState, payload: Data) throws -> Data {
        if record.hardwareBacked == true {
            let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: record.signingKey)
            return try key.signature(for: payload).rawRepresentation
        }
        let key = try P256.Signing.PrivateKey(rawRepresentation: record.signingKey)
        return try key.signature(for: payload).rawRepresentation
    }

    @objc func agreeNoise(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let peerBytes = try Self.decodeBytes(call, "peer")
            let noise = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: record.noiseKey)
            let peerKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerBytes)
            let shared = try noise.sharedSecretFromKeyAgreement(with: peerKey)
            let raw = shared.withUnsafeBytes { Data($0) }
            return ["bytes": raw.base64EncodedString()]
        }
    }

    @objc func pairingWelcome(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let plaintext = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "wrap"),
                label: Self.hpkePairingWelcomeLabel
            )
            return ["bytes": plaintext.base64EncodedString()]
        }
    }

    @objc func validateDirectory(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            _ = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "wrap"),
                label: Self.hpkeDirectoryKeyLabel
            )
            return [:]
        }
    }

    @objc func openDirectoryKey(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let key = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "wrap"),
                label: Self.hpkeDirectoryShellKeyLabel
            )
            guard key.count == 32 else { throw HudsonDeviceKeyError.cryptoFailure }
            return ["bytes": key.base64EncodedString()]
        }
    }

    @objc func openHostObject(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let keyBytes = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "wrap"),
                label: Self.hpkeHostAccountKeyLabel
            )
            let plaintext = try Self.openAead(
                keyBytes: keyBytes,
                associatedData: try Self.decodeBytes(call, "associatedData"),
                ciphertext: try Self.decodeBytes(call, "ciphertext")
            )
            return ["bytes": plaintext.base64EncodedString()]
        }
    }

    @objc func openAccountAttention(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            let keyBytes = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "directory"),
                label: Self.hpkeAccountAttentionLabel
            )
            let plaintext = try Self.openAead(
                keyBytes: keyBytes,
                associatedData: try Self.decodeBytes(call, "associatedData"),
                ciphertext: try Self.decodeBytes(call, "ciphertext")
            )
            return ["bytes": plaintext.base64EncodedString()]
        }
    }

    @objc func openThreadObject(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            _ = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "directory"),
                label: Self.hpkeDirectoryKeyLabel
            )
            let threadKey = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "thread"),
                label: Self.hpkeThreadKeyLabel
            )
            let plaintext = try Self.openAead(
                keyBytes: threadKey,
                associatedData: try Self.decodeBytes(call, "associatedData"),
                ciphertext: try Self.decodeBytes(call, "ciphertext")
            )
            return ["bytes": plaintext.base64EncodedString()]
        }
    }

    @objc func rememberPushThread(_ call: CAPPluginCall) {
        executeGuarded(call) { record in
            guard let thread = call.getString("thread"), thread.hasPrefix("thr_"),
                  let title = call.getString("title"),
                  let account = record.account else {
                throw HudsonDeviceKeyError.invalidInput
            }
            let threadKey = try self.openHpkeWrap(
                record: record,
                wrap: try Self.requireWrap(call, "threadKey"),
                label: Self.hpkeThreadKeyLabel
            )
            let payload: [String: Any] = [
                "account": account.account,
                "thread": thread,
                "title": title,
                "material": threadKey.base64EncodedString()
            ]
            let encoded = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
            try self.upsertKeychainItem(
                service: Self.pushThreadService,
                account: thread,
                data: encoded
            )
            return [:]
        }
    }

    @objc func forgetPushThread(_ call: CAPPluginCall) {
        executeGuarded(call) { _ in
            guard let thread = call.getString("thread"), thread.hasPrefix("thr_") else {
                throw HudsonDeviceKeyError.invalidInput
            }
            self.deleteKeychainService(Self.pushThreadService, account: thread)
            return [:]
        }
    }

    private func executeGuarded(
        _ call: CAPPluginCall,
        operation: @escaping (HudsonDeviceKeychainState) throws -> [String: Any]
    ) {
        execute(call) {
            let generation = try Self.requireGeneration(call)
            let record = try self.requireState(generation: generation)
            return try operation(record)
        }
    }

    private func execute(
        _ call: CAPPluginCall,
        operation: @escaping () throws -> [String: Any]
    ) {
        operationsQueue.async {
            do {
                call.resolve(try operation())
            } catch HudsonDeviceKeyError.generationChanged {
                call.reject("The enrolled device has changed")
            } catch HudsonDeviceKeyError.alreadyEnrolled {
                call.reject("Sign out of this device before pairing again")
            } catch HudsonDeviceKeyError.keychainFailure {
                call.reject("The device Keychain is unavailable")
            } catch {
                call.reject("The device could not perform this key operation")
            }
        }
    }

    func enrolledOrigin() -> URL? {
        operationsQueue.sync {
            guard let origin = try? readState()?.account?.origin else { return nil }
            return URL(string: origin)
        }
    }

    private func readState() throws -> HudsonDeviceKeychainState? {
        for includeGroup in [true, false] {
            var query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: Self.keychainService,
                kSecAttrAccount as String: "primary",
                kSecAttrSynchronizable as String: false,
                kSecReturnData as String: true
            ]
            if includeGroup {
                query[kSecAttrAccessGroup as String] = Self.sharedAccessGroup
            }
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            if status == errSecMissingEntitlement && includeGroup { continue }
            if status == errSecItemNotFound {
                if includeGroup { continue }
                return nil
            }
            guard status == errSecSuccess, let data = result as? Data else {
                throw HudsonDeviceKeyError.keychainFailure(status)
            }
            return try JSONDecoder().decode(HudsonDeviceKeychainState.self, from: data)
        }
        return nil
    }

    private func requireState(generation: UUID) throws -> HudsonDeviceKeychainState {
        guard let state = try readState(), state.generation == generation else {
            throw HudsonDeviceKeyError.generationChanged
        }
        return state
    }

    private func writeState(_ state: HudsonDeviceKeychainState) throws {
        let encoded = try JSONEncoder().encode(state)
        try upsertKeychainItem(service: Self.keychainService, account: "primary", data: encoded)
    }

    private func upsertKeychainItem(service: String, account: String, data: Data) throws {
        var lastStatus: OSStatus = errSecSuccess
        for includeGroup in [true, false] {
            var baseQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
                kSecAttrSynchronizable as String: false
            ]
            if includeGroup {
                baseQuery[kSecAttrAccessGroup as String] = Self.sharedAccessGroup
            }
            let updateStatus = SecItemUpdate(
                baseQuery as CFDictionary,
                [kSecValueData as String: data] as CFDictionary
            )
            if updateStatus == errSecSuccess { return }
            if updateStatus == errSecMissingEntitlement && includeGroup {
                lastStatus = updateStatus
                continue
            }
            if updateStatus != errSecItemNotFound {
                throw HudsonDeviceKeyError.keychainFailure(updateStatus)
            }
            var insertQuery = baseQuery
            insertQuery[kSecValueData as String] = data
            insertQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(insertQuery as CFDictionary, nil)
            if addStatus == errSecSuccess { return }
            if addStatus == errSecMissingEntitlement && includeGroup {
                lastStatus = addStatus
                continue
            }
            throw HudsonDeviceKeyError.keychainFailure(addStatus)
        }
        throw HudsonDeviceKeyError.keychainFailure(lastStatus)
    }

    private func deleteKeychainService(_ service: String, account: String?) {
        for includeGroup in [true, false] {
            var query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrSynchronizable as String: false
            ]
            if includeGroup {
                query[kSecAttrAccessGroup as String] = Self.sharedAccessGroup
            }
            if let account {
                query[kSecAttrAccount as String] = account
            }
            SecItemDelete(query as CFDictionary)
        }
    }

    private struct HpkeWrap {
        let address: Data
        let encapsulated: Data
        let ciphertext: Data
    }

    private func openHpkeWrap(
        record: HudsonDeviceKeychainState,
        wrap: HpkeWrap,
        label: String
    ) throws -> Data {
        let recipient = try P256.KeyAgreement.PrivateKey(rawRepresentation: record.exchangeKey)
        let suite = HPKE.Ciphersuite.P256_SHA256_AES_GCM_256
        var opener = try HPKE.Recipient(
            privateKey: recipient,
            ciphersuite: suite,
            info: Data(label.utf8),
            encapsulatedKey: wrap.encapsulated
        )
        return try opener.open(wrap.ciphertext, authenticating: wrap.address)
    }

    private static func openAead(keyBytes: Data, associatedData: Data, ciphertext: Data) throws -> Data {
        guard keyBytes.count == 32 else { throw HudsonDeviceKeyError.cryptoFailure }
        let box = try AES.GCM.SealedBox(combined: ciphertext)
        return try AES.GCM.open(box, using: SymmetricKey(data: keyBytes), authenticating: associatedData)
    }

    private static func requireGeneration(_ call: CAPPluginCall) throws -> UUID {
        guard let raw = call.getString("generation"), let uuid = UUID(uuidString: raw) else {
            throw HudsonDeviceKeyError.invalidInput
        }
        return uuid
    }

    private static func decodeBytes(_ call: CAPPluginCall, _ key: String) throws -> Data {
        guard let raw = call.getString(key), let data = Data(base64Encoded: raw) else {
            throw HudsonDeviceKeyError.invalidInput
        }
        return data
    }

    private static func requireWrap(_ call: CAPPluginCall, _ key: String) throws -> HpkeWrap {
        guard let fields = call.getObject(key),
              let addressRaw = fields["address"] as? String,
              let encRaw = fields["enc"] as? String,
              let ctRaw = fields["ciphertext"] as? String,
              let address = Data(base64Encoded: addressRaw),
              let enc = Data(base64Encoded: encRaw),
              let ct = Data(base64Encoded: ctRaw) else {
            throw HudsonDeviceKeyError.invalidInput
        }
        return HpkeWrap(address: address, encapsulated: enc, ciphertext: ct)
    }

    private static func decodeObject<T: Decodable>(_ type: T.Type, _ call: CAPPluginCall, _ key: String) throws -> T {
        guard let fields = call.getObject(key) else { throw HudsonDeviceKeyError.invalidInput }
        let raw = try JSONSerialization.data(withJSONObject: fields)
        return try JSONDecoder().decode(type, from: raw)
    }

    private static func encodeDictionary<T: Encodable>(_ value: T) throws -> [String: Any] {
        let data = try JSONEncoder().encode(value)
        guard let dict = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HudsonDeviceKeyError.invalidInput
        }
        return dict
    }

    private static func p256Point(_ raw: Data) -> [String: String] {
        let half = raw.count / 2
        return [
            "x": base64Url(raw.prefix(half)),
            "y": base64Url(raw.suffix(raw.count - half))
        ]
    }

    private static func base64Url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
