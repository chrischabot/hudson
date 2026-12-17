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
    let v: Int
    let id: String
    let k: String
    let th: String?
    let req: String?
    let title: String
    let body: String
    let exp: Int
    let actionIds: [String]?

    var permitsApprovalActions: Bool {
        guard k == "approval",
              let req, !req.isEmpty,
              let actionIds else { return false }
        return actionIds.contains("allow") && actionIds.contains("deny")
    }
}

final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    static let appGroupId = "group.com.hudson.mobile"
    static let approvalCategoryIdentifier = "HUDSON_APPROVAL"
    static let maxPushBodyScalars = 240
    private static let pushThreadService = "com.hudson.mobile.push-thread-v1"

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
        guard !timeWillExpire, !expired, let notice, let threadId = notice.th, !threadId.isEmpty else {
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
        let opened = Self.openNotice(from: request.content.userInfo["data"] as? [String: Any], now: Date().timeIntervalSince1970)
        let projection = Self.resolveProjection(
            fallbackTitle: fallbackTitle,
            fallbackBody: fallbackBody,
            previewLevel: previewLevel,
            expired: opened == nil,
            timeWillExpire: false,
            notice: opened?.notice,
            threadTitle: opened?.threadTitle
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

    private static func openNotice(
        from push: [String: Any]?,
        now: TimeInterval
    ) -> (notice: NotificationDecryptedNotice, threadTitle: String)? {
        guard let push,
              let thread = push["th"] as? String, thread.hasPrefix("thr_"),
              let id = push["id"] as? String, id.hasPrefix("ntf_"),
              let sealedBase64 = push["s"] as? String,
              let header = push["header"] as? [String: Any],
              let expiry = header["exp"] as? Int, Double(expiry) > now,
              let sealed = decodeBase64Url(sealedBase64),
              let receipt = readPushThreadReceipt(thread: thread),
              let keyBytes = Data(base64Encoded: receipt.material),
              keyBytes.count == 32,
              let aad = try? JSONSerialization.data(
                withJSONObject: ["account": receipt.account, "id": id, "thread": thread],
                options: [.sortedKeys, .withoutEscapingSlashes]
              ),
              let box = try? AES.GCM.SealedBox(combined: sealed),
              let plaintext = try? AES.GCM.open(box, using: SymmetricKey(data: keyBytes), authenticating: aad),
              let notice = try? JSONDecoder().decode(NotificationDecryptedNotice.self, from: plaintext),
              notice.v == 1,
              notice.id == id,
              notice.th == thread,
              notice.exp == expiry else {
            return nil
        }
        return (notice, receipt.title)
    }

    private struct StoredPushReceipt: Decodable {
        let account: String
        let thread: String
        let title: String
        let material: String
    }

    private static func readPushThreadReceipt(thread: String) -> StoredPushReceipt? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: pushThreadService,
            kSecAttrAccount as String: thread,
            kSecAttrSynchronizable as String: false,
            kSecReturnData as String: true
        ]
        var found: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess,
              let raw = found as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(StoredPushReceipt.self, from: raw)
    }

    private static func decodeBase64Url(_ raw: String) -> Data? {
        guard (1...2731).contains(raw.utf8.count) else { return nil }
        let base64 = raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let padding = (4 - base64.utf8.count % 4) % 4
        guard let bytes = Data(base64Encoded: base64 + String(repeating: "=", count: padding)),
              bytes.count <= 2048 else {
            return nil
        }
        return bytes
    }
}
