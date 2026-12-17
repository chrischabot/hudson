import Foundation
import UIKit
import UniformTypeIdentifiers

enum ShareExtensionRoute: Equatable, Sendable {
    case signInCallback
    case sharedCapture(String)
    case ignore
}

struct ShareExtensionClassifier: Sendable {
    static let appGroupId = "group.com.hudson.mobile"
    static let captureChangedNotification = CFNotificationName(
        rawValue: "com.hudson.mobile.capture.changed" as CFString
    )
    static let signInChangedNotification = CFNotificationName(
        rawValue: "com.hudson.mobile.signin.changed" as CFString
    )

    static func containsSignInCallback(_ rawText: String) -> Bool {
        let decoded = rawText.removingPercentEncoding ?? rawText
        let callbackPattern = #"(?i)(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?/auth/callback\b|hudson://auth-callback\b"#
        if decoded.range(of: callbackPattern, options: .regularExpression) != nil {
            return true
        }
        let lowered = decoded.lowercased()
        if lowered.contains("/auth/callback") && (lowered.contains("code=") || lowered.contains("error=")) {
            return true
        }
        let isLoopback = lowered.contains("127.0.0.1") || lowered.contains("localhost") || lowered.contains("[::1]")
        if isLoopback && lowered.contains("state=") && (lowered.contains("code=") || lowered.contains("error=")) {
            return true
        }
        return false
    }

    static func classify(url: String?, text: String?) -> ShareExtensionRoute {
        let candidate = (url ?? text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !candidate.isEmpty else { return .ignore }
        if containsSignInCallback(candidate) {
            return .signInCallback
        }
        return .sharedCapture(candidate)
    }
}

private struct ShareCaptureEnvelope: Codable, Sendable {
    let id: UUID
    let text: String
    let createdAt: Date
}

@MainActor
final class ShareViewController: UIViewController {
    private var hasHandledShare = false

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !hasHandledShare, let context = extensionContext else { return }
        hasHandledShare = true

        let providers = context.inputItems
            .compactMap { $0 as? NSExtensionItem }
            .flatMap { $0.attachments ?? [] }

        let urlProvider = providers.first {
            $0.hasItemConformingToTypeIdentifier(UTType.url.identifier)
        }
        let textProvider = providers.first {
            $0.hasItemConformingToTypeIdentifier(UTType.plainText.identifier)
        }

        guard let provider = urlProvider ?? textProvider else {
            context.completeRequest(returningItems: [])
            return
        }

        let targetType = urlProvider != nil ? UTType.url : UTType.plainText
        provider.loadItem(forTypeIdentifier: targetType.identifier, options: nil) { [weak self] item, error in
            let sharedUrl = (item as? URL)?.absoluteString
            let sharedText = item as? String
            Task { @MainActor [weak self] in
                guard let self, let activeContext = self.extensionContext else { return }
                if let error {
                    activeContext.cancelRequest(withError: error)
                    return
                }
                switch ShareExtensionClassifier.classify(url: sharedUrl, text: sharedText) {
                case .ignore:
                    activeContext.completeRequest(returningItems: [])
                case .signInCallback:
                    if let raw = sharedUrl ?? sharedText, let callbackUrl = URL(string: raw) {
                        Self.divertSignInCallback(callbackUrl)
                    }
                    activeContext.completeRequest(returningItems: [])
                case .sharedCapture(let text):
                    do {
                        try Self.persistSharedCapture(text)
                        activeContext.completeRequest(returningItems: [])
                    } catch {
                        activeContext.cancelRequest(withError: error)
                    }
                }
            }
        }
    }

    private static func persistSharedCapture(_ text: String) throws {
        guard let groupRoot = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: ShareExtensionClassifier.appGroupId
        ) else {
            throw CocoaError(.fileNoSuchFile)
        }
        let folder = groupRoot.appendingPathComponent("shared-captures", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let record = ShareCaptureEnvelope(id: UUID(), text: text, createdAt: Date())
        let payload = try JSONEncoder().encode(record)
        let target = folder.appendingPathComponent(record.id.uuidString)
        try payload.write(to: target, options: [.atomic, .completeFileProtection])
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            ShareExtensionClassifier.captureChangedNotification,
            nil,
            nil,
            true
        )
    }

    private static func divertSignInCallback(_ url: URL) {
        guard let groupRoot = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: ShareExtensionClassifier.appGroupId
        ),
              url.absoluteString.utf8.count <= 8192 else {
            return
        }
        let payload: [String: String] = ["url": url.absoluteString]
        guard let encoded = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
            return
        }
        let target = groupRoot.appendingPathComponent("received-sign-in")
        try? encoded.write(to: target, options: [.atomic, .completeFileProtection])
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            ShareExtensionClassifier.signInChangedNotification,
            nil,
            nil,
            true
        )
    }
}
