import CryptoKit
import Foundation
import Security
import UserNotifications

struct NotificationServiceProjection: Sendable {
    let title: String
    let body: String
    let threadId: String?
    let categoryIdentifier: String
    let usedFallback: Bool
}

struct NotificationDecryptedNotice: Decodable, Sendable {
    let notificationId: String
    let hostId: String
    let threadId: String?
    let threadTitle: String?
    let kind: String
    let title: String
    let body: String
    let link: String?
    let actionIds: [String]?
    let requestId: String?
    let expiresAt: Int?

    var permitsApprovalActions: Bool {
        guard kind == "approval",
              let actionIds else { return false }
        return actionIds.contains("allow") && actionIds.contains("deny")
    }
}

final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    static let appGroupId = "group.com.hudson.mobile"
    static let approvalCategoryIdentifier = "HUDSON_APPROVAL"
    static let maxPushBodyScalars = 240
    private static let deviceKeychainService = "com.hudson.mobile.device"
    private static let deviceKeychainAccount = "primary"
    private static let notificationDomain = "hudson/notification/v1"
    private static let notificationKeyInfo = "hudson/notification-key/v1"
    private static let hpkeEncBytes = 65

    private let stateLock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var fallbackContent: UNMutableNotificationContent?

    static func resolveProjection(
        fallbackTitle: String,
        fallbackBody: String,
        previewLevel: String,
        expired: Bool,
        timeWillExpire: Bool,
        notice: NotificationDecryptedNotice?,
        threadTitle: String?
    ) -> NotificationServiceProjection {
        guard !timeWillExpire, !expired, let notice else {
            return NotificationServiceProjection(
                title: fallbackTitle,
                body: fallbackBody,
                threadId: nil,
                categoryIdentifier: "",
                usedFallback: true
            )
        }
        guard notice.body.unicodeScalars.count <= maxPushBodyScalars else {
            return NotificationServiceProjection(
                title: fallbackTitle,
                body: fallbackBody,
                threadId: nil,
                categoryIdentifier: "",
                usedFallback: true
            )
        }
        let threadId = notice.threadId.flatMap { $0.isEmpty ? nil : $0 }
        let categoryIdentifier = notice.permitsApprovalActions ? approvalCategoryIdentifier : ""
        switch previewLevel {
        case "private":
            return NotificationServiceProjection(
                title: fallbackTitle,
                body: fallbackBody,
                threadId: threadId,
                categoryIdentifier: categoryIdentifier,
                usedFallback: false
            )
        case "title":
            let trimmedTitle = threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if trimmedTitle.isEmpty {
                return NotificationServiceProjection(
                    title: fallbackTitle,
                    body: fallbackBody,
                    threadId: threadId,
                    categoryIdentifier: categoryIdentifier,
                    usedFallback: true
                )
            }
            return NotificationServiceProjection(
                title: trimmedTitle,
                body: "",
                threadId: threadId,
                categoryIdentifier: categoryIdentifier,
                usedFallback: false
            )
        case "full":
            return NotificationServiceProjection(
                title: notice.title,
                body: notice.body,
                threadId: threadId,
                categoryIdentifier: categoryIdentifier,
                usedFallback: false
            )
        default:
            return NotificationServiceProjection(
                title: fallbackTitle,
                body: fallbackBody,
                threadId: threadId,
                categoryIdentifier: categoryIdentifier,
                usedFallback: true
            )
        }
    }

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler complete: @escaping (UNNotificationContent) -> Void
    ) {
        guard let visible = request.content.mutableCopy() as? UNMutableNotificationContent else {
            complete(request.content)
            return
        }
        visible.categoryIdentifier = ""
        let fallbackTitle = visible.title
        let fallbackBody = visible.body

        stateLock.lock()
        contentHandler = complete
        fallbackContent = visible
        stateLock.unlock()

        let previewLevel = UserDefaults(suiteName: Self.appGroupId)?.string(forKey: "push-preview") ?? "title"
        let envelope = request.content.userInfo["hudson"] as? [String: Any]
        let deviceState = Self.readDeviceState()
        let notice = Self.openNotice(
            from: envelope,
            exchangeKey: deviceState?.exchangeKey,
            accountId: deviceState?.account?.account,
            now: Date().timeIntervalSince1970
        )
        let projection = Self.resolveProjection(
            fallbackTitle: fallbackTitle,
            fallbackBody: fallbackBody,
            previewLevel: previewLevel,
            expired: notice == nil,
            timeWillExpire: false,
            notice: notice,
            threadTitle: notice?.threadTitle
        )
        visible.title = projection.title
        visible.body = projection.body
        visible.categoryIdentifier = projection.categoryIdentifier
        if let threadId = projection.threadId {
            visible.threadIdentifier = threadId
        }
        deliver(visible)
    }

    override func serviceExtensionTimeWillExpire() {
        stateLock.lock()
        let handler = contentHandler
        let fallback = fallbackContent
        contentHandler = nil
        fallbackContent = nil
        stateLock.unlock()

        if let handler, let fallback {
            fallback.categoryIdentifier = ""
            handler(fallback)
        }
    }

    private func deliver(_ content: UNNotificationContent) {
        stateLock.lock()
        let handler = contentHandler
        contentHandler = nil
        fallbackContent = nil
        stateLock.unlock()
        handler?(content)
    }

    static func openNotice(
        from hudson: [String: Any]?,
        exchangeKey: Data?,
        accountId: String?,
        now: TimeInterval
    ) -> NotificationDecryptedNotice? {
        guard let hudson,
              let accountId, !accountId.isEmpty,
              let exchangeKey, exchangeKey.count == 32,
              let notificationId = hudson["id"] as? String, !notificationId.isEmpty,
              let sealedBase64 = hudson["sealed"] as? String,
              let wrapBase64 = hudson["wrap"] as? String else {
            return nil
        }
        if let expiryNumber = hudson["exp"] as? NSNumber, expiryNumber.doubleValue <= now {
            return nil
        }
        guard let sealed = decodeBase64Url(sealedBase64, maxBytes: 4096),
              let wrap = decodeBase64Url(wrapBase64, maxBytes: 512),
              wrap.count > hpkeEncBytes else {
            return nil
        }
        let aadObject: [String: Any] = [
            "account": accountId,
            "domain": notificationDomain,
            "notificationId": notificationId
        ]
        guard let aad = try? JSONSerialization.data(
            withJSONObject: aadObject,
            options: [.sortedKeys, .withoutEscapingSlashes]
        ) else {
            return nil
        }
        let enc = wrap.prefix(hpkeEncBytes)
        let wrapCiphertext = wrap.dropFirst(hpkeEncBytes)
        guard let recipient = try? P256.KeyAgreement.PrivateKey(rawRepresentation: exchangeKey),
              var opener = try? HPKE.Recipient(
                privateKey: recipient,
                ciphersuite: .P256_SHA256_AES_GCM_256,
                info: Data(notificationKeyInfo.utf8),
                encapsulatedKey: enc
              ),
              let contentKey = try? opener.open(wrapCiphertext, authenticating: aad),
              contentKey.count == 32,
              let box = try? AES.GCM.SealedBox(combined: sealed),
              let plaintext = try? AES.GCM.open(box, using: SymmetricKey(data: contentKey), authenticating: aad),
              let notice = try? JSONDecoder().decode(NotificationDecryptedNotice.self, from: plaintext),
              notice.notificationId == notificationId else {
            return nil
        }
        if let exp = notice.expiresAt, Double(exp) <= now {
            return nil
        }
        if let envelopeThreadId = hudson["threadId"] as? String,
           let noticeThreadId = notice.threadId,
           envelopeThreadId != noticeThreadId {
            return nil
        }
        return notice
    }

    private struct StoredDeviceAccount: Decodable {
        let account: String
    }

    private struct StoredDeviceState: Decodable {
        let exchangeKey: Data
        let account: StoredDeviceAccount?
    }

    private static func readDeviceState() -> StoredDeviceState? {
        for includeGroup in [true, false] {
            var query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: deviceKeychainService,
                kSecAttrAccount as String: deviceKeychainAccount,
                kSecAttrSynchronizable as String: false,
                kSecReturnData as String: true
            ]
            if includeGroup {
                query[kSecAttrAccessGroup as String] = appGroupId
            }
            var found: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &found)
            if status == errSecMissingEntitlement && includeGroup { continue }
            if status == errSecItemNotFound && includeGroup { continue }
            guard status == errSecSuccess, let raw = found as? Data else {
                return nil
            }
            return try? JSONDecoder().decode(StoredDeviceState.self, from: raw)
        }
        return nil
    }

    private static func decodeBase64Url(_ raw: String, maxBytes: Int) -> Data? {
        let maxChars = ((maxBytes + 2) / 3) * 4
        guard (1...maxChars).contains(raw.utf8.count) else { return nil }
        let base64 = raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let padding = (4 - base64.utf8.count % 4) % 4
        guard let bytes = Data(base64Encoded: base64 + String(repeating: "=", count: padding)),
              bytes.count <= maxBytes else {
            return nil
        }
        return bytes
    }
}
