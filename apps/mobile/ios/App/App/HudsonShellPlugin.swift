import AVFoundation
import Capacitor
import CryptoKit
import Foundation
import Speech
import UIKit
import UserNotifications

struct HudsonSharedCaptureRecord: Codable, Sendable {
    let id: UUID
    let text: String
    let createdAt: Date

    static let appGroupId = "group.com.hudson.mobile"
    static let changedNotification = CFNotificationName(
        rawValue: "com.hudson.mobile.capture.changed" as CFString
    )

    private static func folder() throws -> URL {
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: appGroupId
        ) else {
            throw CocoaError(.fileNoSuchFile)
        }
        return container.appendingPathComponent("shared-captures", isDirectory: true)
    }

    static func first() throws -> HudsonSharedCaptureRecord? {
        let directory = try folder()
        guard FileManager.default.fileExists(atPath: directory.path) else { return nil }
        let entries = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil
        )
        var earliest: HudsonSharedCaptureRecord?
        for file in entries {
            guard let id = UUID(uuidString: file.lastPathComponent) else { continue }
            let raw: Data
            do {
                raw = try Data(contentsOf: file)
            } catch CocoaError.fileReadNoSuchFile {
                continue
            }
            let record = try JSONDecoder().decode(HudsonSharedCaptureRecord.self, from: raw)
            guard record.id == id else { throw CocoaError(.fileReadCorruptFile) }
            if let current = earliest,
               (current.createdAt, current.id.uuidString) <= (record.createdAt, record.id.uuidString) {
                continue
            }
            earliest = record
        }
        return earliest
    }

    static func acknowledge(_ id: UUID) throws {
        let file = try folder().appendingPathComponent(id.uuidString)
        do {
            try FileManager.default.removeItem(at: file)
        } catch CocoaError.fileNoSuchFile {
            return
        }
    }

    static func eraseAll() throws {
        HudsonReceivedSignInRecord.erase()
        guard let directory = try? folder() else { return }
        do {
            try FileManager.default.removeItem(at: directory)
        } catch CocoaError.fileNoSuchFile {
            return
        }
    }
}

struct HudsonReceivedSignInRecord: Codable, Sendable {
    let url: String

    static let appGroupId = HudsonSharedCaptureRecord.appGroupId
    static let fileName = "received-sign-in"
    static let maxUtf8Bytes = 8192
    static let changedNotification = CFNotificationName(
        rawValue: "com.hudson.mobile.signin.changed" as CFString
    )

    private static func fileURL() -> URL? {
        FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: appGroupId
        )?.appendingPathComponent(fileName, isDirectory: false)
    }

    static func take() -> String? {
        guard let source = fileURL(),
              FileManager.default.fileExists(atPath: source.path) else {
            return nil
        }
        let claimed = source.deletingLastPathComponent()
            .appendingPathComponent("received-sign-in.claiming-\(UUID().uuidString)", isDirectory: false)
        let readTarget: URL
        do {
            try FileManager.default.moveItem(at: source, to: claimed)
            readTarget = claimed
        } catch {
            readTarget = source
        }
        defer {
            try? FileManager.default.removeItem(at: readTarget)
        }
        guard let raw = try? Data(contentsOf: readTarget),
              let record = try? JSONDecoder().decode(HudsonReceivedSignInRecord.self, from: raw),
              !record.url.isEmpty,
              record.url.utf8.count <= maxUtf8Bytes else {
            return nil
        }
        return record.url
    }

    static func erase() {
        guard let target = fileURL() else { return }
        try? FileManager.default.removeItem(at: target)
    }
}

@objc(HudsonShellPlugin)
final class HudsonShellPlugin: CAPPlugin, CAPBridgedPlugin, NotificationHandlerProtocol, @unchecked Sendable {
    let identifier = "HudsonShellPlugin"
    let jsName = "HudsonShell"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takeDeepLink", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "notificationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openNotificationSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showNotification", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "withdrawNotification", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBadge", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takeNotificationActions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "registerPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "currentPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unregisterPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPushPreview", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sharedCapture", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "acknowledgeCapture", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listenForCallback", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "receiveCallback", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeCallback", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startDictation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopDictation", returnType: CAPPluginReturnPromise)
    ]

    private static let approvalCategoryIdentifier = "HUDSON_APPROVAL"
    private static let maxDeepLinkUtf8Bytes = 8192
    private static let callbackExpirySeconds: TimeInterval = 600

    @MainActor private var activeExport: (call: CAPPluginCall, directory: URL)?
    @MainActor private var pendingDeepLink: String?
    @MainActor private var pendingSignInCallback: String?
    @MainActor private var pendingNotificationActions: [[String: Any]] = []
    @MainActor private var pendingCallbacks: [String: (redirect: String, state: String, expiresAt: Date, receivedUrl: String?)] = [:]
    @MainActor private var pushTokenHex: String?
    @MainActor private var pendingPushRegistrations: [CAPPluginCall] = []
    @MainActor var onRoomEvent: ((String, [String: Any]) -> Void)?
    @MainActor private var speechEngine: AVAudioEngine?
    @MainActor private var speechRequest: SFSpeechAudioBufferRecognitionRequest?
    @MainActor private var speechTask: SFSpeechRecognitionTask?
    @MainActor private var speechRecognizer: SFSpeechRecognizer?
    @MainActor private static var registeredCategories: Set<UNNotificationCategory> = []
    @MainActor private static var notificationGeneration: UInt64 = 0
    private let notificationCenter = UNUserNotificationCenter.current()

    override func load() {
        bridge?.notificationRouter.localNotificationHandler = self
        bridge?.notificationRouter.pushNotificationHandler = self
        Task { @MainActor [weak self] in
            guard let self else { return }
            Self.registeredCategories.insert(Self.approvalCategory)
            self.notificationCenter.setNotificationCategories(Self.registeredCategories)
        }
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                let plugin = Unmanaged<HudsonShellPlugin>.fromOpaque(observer).takeUnretainedValue()
                Task { @MainActor in
                    plugin.notifyListeners("sharedCapture", data: [:])
                    plugin.onRoomEvent?("sharedCapture", [:])
                }
            },
            HudsonSharedCaptureRecord.changedNotification.rawValue,
            nil,
            .deliverImmediately
        )
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                let plugin = Unmanaged<HudsonShellPlugin>.fromOpaque(observer).takeUnretainedValue()
                Task { @MainActor in
                    _ = plugin.ingestReceivedSignInFromAppGroup()
                }
            },
            HudsonReceivedSignInRecord.changedNotification.rawValue,
            nil,
            .deliverImmediately
        )
    }

    deinit {
        CFNotificationCenterRemoveObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            HudsonSharedCaptureRecord.changedNotification,
            nil
        )
        CFNotificationCenterRemoveObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            HudsonReceivedSignInRecord.changedNotification,
            nil
        )
    }

    @objc func openExternal(_ call: sending CAPPluginCall) {
        guard let raw = call.getString("url"),
              let components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil,
              let targetUrl = components.url else {
            call.reject("External links must use HTTP or HTTPS")
            return
        }
        Task { @MainActor in
            let opened = await UIApplication.shared.open(targetUrl, options: [:])
            if opened {
                call.resolve()
            } else {
                call.reject("The link could not be opened")
            }
        }
    }

    @objc func saveFile(_ call: sending CAPPluginCall) {
        guard let name = call.getString("name"),
              !name.isEmpty,
              name != ".",
              name != "..",
              !name.contains("/"),
              !name.contains("\\"),
              !name.contains("\0"),
              let base64 = call.getString("data"),
              let payload = Data(base64Encoded: base64) else {
            call.reject("Invalid file to save")
            return
        }
        Task { @MainActor [weak self] in
            guard let self,
                  self.activeExport == nil,
                  let presenter = self.bridge?.viewController,
                  presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil else {
                call.reject("The file picker is unavailable")
                return
            }
            let exportDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("hudson-exports", isDirectory: true)
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: exportDir, withIntermediateDirectories: true)
                let fileUrl = exportDir.appendingPathComponent(name, isDirectory: false)
                try payload.write(to: fileUrl, options: [.atomic, .completeFileProtection])
                let picker = UIDocumentPickerViewController(forExporting: [fileUrl], asCopy: true)
                picker.delegate = self
                self.activeExport = (call, exportDir)
                presenter.present(picker, animated: true)
            } catch {
                try? FileManager.default.removeItem(at: exportDir)
                call.reject("The file could not be prepared for saving")
            }
        }
    }

    @objc func tap(_ call: sending CAPPluginCall) {
        Task { @MainActor in
            UISelectionFeedbackGenerator().selectionChanged()
            call.resolve()
        }
    }

    @objc func takeDeepLink(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.resolve()
                return
            }
            _ = self.ingestReceivedSignInFromAppGroup()
            if let link = self.pendingDeepLink {
                self.pendingDeepLink = nil
                call.resolve(["url": link])
            } else if let signIn = self.pendingSignInCallback,
                      signIn.hasPrefix("hudson://"),
                      signIn.utf8.count <= Self.maxDeepLinkUtf8Bytes {
                self.pendingSignInCallback = nil
                call.resolve(["url": signIn])
            } else {
                call.resolve()
            }
        }
    }

    @objc func notificationPermission(_ call: sending CAPPluginCall) {
        Task {
            let settings = await notificationCenter.notificationSettings()
            let permission: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                permission = "granted"
            case .denied:
                permission = "denied"
            case .notDetermined:
                permission = "default"
            @unknown default:
                permission = "unsupported"
            }
            call.resolve(["permission": permission])
        }
    }

    @objc func requestNotificationPermission(_ call: sending CAPPluginCall) {
        Task {
            do {
                let granted = try await notificationCenter.requestAuthorization(options: [.alert, .badge, .sound])
                call.resolve(["permission": granted ? "granted" : "denied"])
            } catch {
                call.reject("Notification permission could not be requested")
            }
        }
    }

    @objc func openNotificationSettings(_ call: sending CAPPluginCall) {
        let targetString = UIApplication.openNotificationSettingsURLString
        guard let url = URL(string: targetString) else {
            call.reject("Notification settings are unavailable")
            return
        }
        Task { @MainActor in
            let opened = await UIApplication.shared.open(url, options: [:])
            if opened {
                call.resolve()
            } else {
                call.reject("Notification settings could not be opened")
            }
        }
    }

    @objc func showNotification(_ call: sending CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty,
              let title = call.getString("title") else {
            call.reject("Invalid notification")
            return
        }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = call.getString("body") ?? ""
        if call.getBool("silent") != true {
            content.sound = .default
        }
        if let threadId = call.getString("threadId"), !threadId.isEmpty {
            content.threadIdentifier = threadId
        }
        let rawActions = call.getArray("actions", [String: Any].self) ?? []
        let parsedActions = rawActions.prefix(4).compactMap(LocalNotificationAction.init)
        Task { @MainActor [weak self] in
            guard let self else { return }
            let generation = Self.notificationGeneration
            if let category = Self.makeCategory(for: parsedActions) {
                let existing = await self.notificationCenter.notificationCategories()
                guard generation == Self.notificationGeneration else {
                    call.reject("The notification account signed out")
                    return
                }
                Self.registeredCategories.formUnion(existing)
                Self.registeredCategories.insert(category)
                self.notificationCenter.setNotificationCategories(Self.registeredCategories)
                content.categoryIdentifier = category.identifier
            }
            self.notificationCenter.removeDeliveredNotifications(withIdentifiers: [id])
            do {
                try await self.notificationCenter.add(
                    UNNotificationRequest(identifier: id, content: content, trigger: nil)
                )
                if generation != Self.notificationGeneration {
                    self.notificationCenter.removePendingNotificationRequests(withIdentifiers: [id])
                    self.notificationCenter.removeDeliveredNotifications(withIdentifiers: [id])
                }
                call.resolve()
            } catch {
                call.reject("The notification could not be shown")
            }
        }
    }

    @objc func withdrawNotification(_ call: sending CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty else {
            call.reject("Invalid notification")
            return
        }
        notificationCenter.removePendingNotificationRequests(withIdentifiers: [id])
        notificationCenter.removeDeliveredNotifications(withIdentifiers: [id])
        call.resolve()
    }

    @objc func setBadge(_ call: sending CAPPluginCall) {
        let count = max(0, call.getInt("count") ?? 0)
        Task {
            do {
                try await notificationCenter.setBadgeCount(count)
                call.resolve()
            } catch {
                call.reject("The badge could not be changed")
            }
        }
    }

    @objc func takeNotificationActions(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.resolve(["actions": []])
                return
            }
            let actions = self.pendingNotificationActions
            self.pendingNotificationActions.removeAll()
            call.resolve(["actions": actions])
        }
    }

    @objc func registerPush(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("Push registration is unavailable")
                return
            }
            if let token = self.pushTokenHex, !token.isEmpty {
                call.resolve(["token": token, "registered": true])
                return
            }
            self.pendingPushRegistrations.append(call)
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func didRegisterForRemoteNotifications(_ deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.pushTokenHex = token
            let pending = self.pendingPushRegistrations
            self.pendingPushRegistrations.removeAll()
            for call in pending {
                call.resolve(["token": token, "registered": true])
            }
            self.notifyListeners("pushToken", data: ["token": token])
            self.onRoomEvent?("pushToken", ["token": token])
        }
    }

    func didFailToRegisterForRemoteNotifications(_ error: Error) {
        let message = error.localizedDescription
        Task { @MainActor [weak self] in
            guard let self else { return }
            let pending = self.pendingPushRegistrations
            self.pendingPushRegistrations.removeAll()
            for call in pending {
                call.reject(message.isEmpty ? "Push registration failed" : message)
            }
        }
    }

    @objc func currentPush(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            if let token = self?.pushTokenHex {
                call.resolve(["token": token])
            } else {
                call.resolve([:])
            }
        }
    }

    @objc func unregisterPush(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            self?.pushTokenHex = nil
            UIApplication.shared.unregisterForRemoteNotifications()
            call.resolve()
        }
    }

    @objc func setPushPreview(_ call: sending CAPPluginCall) {
        guard let level = call.getString("level"),
              level == "private" || level == "title" || level == "full" else {
            call.reject("Invalid notification preview level")
            return
        }
        UserDefaults(suiteName: HudsonSharedCaptureRecord.appGroupId)?.set(level, forKey: "push-preview")
        call.resolve()
    }

    @objc func sharedCapture(_ call: sending CAPPluginCall) {
        do {
            guard let capture = try HudsonSharedCaptureRecord.first() else {
                call.resolve()
                return
            }
            call.resolve(["id": capture.id.uuidString, "text": capture.text])
        } catch {
            call.reject("The shared items could not be read")
        }
    }

    @objc func acknowledgeCapture(_ call: sending CAPPluginCall) {
        guard let rawId = call.getString("id"), let uuid = UUID(uuidString: rawId) else {
            call.reject("Invalid shared item")
            return
        }
        do {
            try HudsonSharedCaptureRecord.acknowledge(uuid)
            call.resolve()
        } catch {
            call.reject("The shared item could not be cleared")
        }
    }

    @objc func listenForCallback(_ call: sending CAPPluginCall) {
        guard let redirect = call.getString("redirect"), !redirect.isEmpty,
              let state = call.getString("state"), !state.isEmpty else {
            call.reject("Invalid callback parameters")
            return
        }
        let id = UUID().uuidString
        let expiresAt = Date().addingTimeInterval(Self.callbackExpirySeconds)
        Task { @MainActor [weak self] in
            self?.pendingCallbacks[id] = (redirect, state, expiresAt, nil)
            call.resolve(["id": id])
        }
    }

    @objc func receiveCallback(_ call: sending CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty else {
            call.reject("Invalid callback reference")
            return
        }
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("Callback listener expired or unavailable")
                return
            }
            _ = self.ingestReceivedSignInFromAppGroup()
            guard let entry = self.pendingCallbacks[id], entry.expiresAt > Date() else {
                self.pendingCallbacks.removeValue(forKey: id)
                call.reject("Callback listener expired or unavailable")
                return
            }
            if let received = entry.receivedUrl {
                self.pendingCallbacks.removeValue(forKey: id)
                call.resolve(["url": received])
            } else if let buffered = self.pendingSignInCallback,
                      Self.callbackMatches(buffered, redirect: entry.redirect, state: entry.state) {
                self.pendingSignInCallback = nil
                self.pendingCallbacks.removeValue(forKey: id)
                call.resolve(["url": buffered])
            } else {
                call.resolve([:])
            }
        }
    }

    @objc func closeCallback(_ call: sending CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty else {
            call.reject("Invalid callback reference")
            return
        }
        Task { @MainActor [weak self] in
            self?.pendingCallbacks.removeValue(forKey: id)
            call.resolve()
        }
    }

    @MainActor
    func takeSignInCallback() -> String? {
        if let ingested = ingestReceivedSignInFromAppGroup() {
            if pendingSignInCallback == ingested {
                pendingSignInCallback = nil
            }
            return ingested
        }
        if let buffered = pendingSignInCallback {
            pendingSignInCallback = nil
            return buffered
        }
        return nil
    }

    @MainActor
    private func ingestReceivedSignInFromAppGroup() -> String? {
        guard let received = HudsonReceivedSignInRecord.take() else {
            return nil
        }
        let now = Date()
        for (callbackId, entry) in pendingCallbacks where entry.expiresAt > now && entry.receivedUrl == nil {
            if Self.callbackMatches(received, redirect: entry.redirect, state: entry.state) {
                pendingCallbacks[callbackId] = (entry.redirect, entry.state, entry.expiresAt, received)
                return received
            }
        }
        pendingSignInCallback = received
        return received
    }

    private static func callbackMatches(_ rawUrl: String, redirect: String, state: String) -> Bool {
        if let components = URLComponents(string: rawUrl),
           let queryState = components.queryItems?.first(where: { $0.name == "state" })?.value {
            return queryState == state
        }
        return rawUrl.hasPrefix(redirect)
    }

    func receiveDeepLink(_ url: URL) {
        guard url.scheme == "hudson", url.absoluteString.utf8.count <= Self.maxDeepLinkUtf8Bytes else {
            return
        }
        let link = url.absoluteString
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.hasListeners("deepLink") || self.onRoomEvent != nil {
                self.pendingDeepLink = nil
                self.notifyListeners("deepLink", data: ["url": link])
                self.onRoomEvent?("deepLink", ["url": link])
            } else {
                self.pendingDeepLink = link
            }
        }
    }

    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        notification.request.content.sound == nil ? [.banner, .list] : [.banner, .list, .sound]
    }

    func didReceive(response: UNNotificationResponse) {
        let request = response.notification.request
        let identifier = response.actionIdentifier
        let action: String
        if identifier == UNNotificationDefaultActionIdentifier {
            action = "open"
        } else if identifier.hasPrefix("hudson.") {
            action = String(identifier.dropFirst("hudson.".count))
        } else {
            return
        }
        let reply = (response as? UNTextInputNotificationResponse)?.userText
        let isRemote = request.trigger is UNPushNotificationTrigger
        let threadId = request.content.threadIdentifier
        let requestId = request.identifier
        Task { @MainActor [weak self] in
            guard let self else { return }
            if isRemote, action == "open", threadId.hasPrefix("thr_"),
               let url = URL(string: "hudson://thread/" + threadId) {
                self.receiveDeepLink(url)
                return
            }
            var payload: [String: Any] = [
                "notificationId": requestId,
                "action": action,
                "requestId": requestId
            ]
            if let reply {
                payload["reply"] = reply
            }
            if self.hasListeners("notificationAction") || self.onRoomEvent != nil {
                self.notifyListeners("notificationAction", data: payload)
                self.onRoomEvent?("notificationAction", payload)
            } else {
                self.pendingNotificationActions.append(payload)
            }
        }
    }

    @MainActor
    static func eraseNotificationHistory() {
        notificationGeneration &+= 1
        registeredCategories = [approvalCategory]
        let center = UNUserNotificationCenter.current()
        center.setNotificationCategories(registeredCategories)
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    @MainActor
    private func finishExport(saved: Bool) {
        guard let current = activeExport else { return }
        activeExport = nil
        try? FileManager.default.removeItem(at: current.directory)
        if saved {
            current.call.resolve()
        } else {
            current.call.reject("File saving was cancelled")
        }
    }

    private struct LocalNotificationAction: Encodable {
        let id: String
        let label: String
        let reply: Bool

        init?(_ data: [String: Any]) {
            guard let id = data["id"] as? String, !id.isEmpty,
                  let label = data["label"] as? String, !label.isEmpty else { return nil }
            self.id = "hudson." + id
            self.label = label
            self.reply = (data["reply"] as? Bool) == true
        }

        var native: UNNotificationAction {
            if reply {
                return UNTextInputNotificationAction(
                    identifier: id,
                    title: label,
                    options: [.foreground],
                    textInputButtonTitle: "Send",
                    textInputPlaceholder: "Reply"
                )
            }
            return UNNotificationAction(identifier: id, title: label, options: [.foreground])
        }
    }

    private static var approvalCategory: UNNotificationCategory {
        UNNotificationCategory(
            identifier: approvalCategoryIdentifier,
            actions: [
                UNNotificationAction(identifier: "hudson.allow", title: "Allow", options: [.foreground]),
                UNNotificationAction(identifier: "hudson.deny", title: "Deny", options: [.foreground])
            ],
            intentIdentifiers: [],
            options: []
        )
    }

    private static func makeCategory(for actions: [LocalNotificationAction]) -> UNNotificationCategory? {
        guard !actions.isEmpty else { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        guard let data = try? encoder.encode(actions) else { return nil }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        return UNNotificationCategory(
            identifier: "hudson." + digest,
            actions: actions.map(\.native),
            intentIdentifiers: [],
            options: []
        )
    }
}

extension HudsonShellPlugin: UIDocumentPickerDelegate {
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finishExport(saved: !urls.isEmpty)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finishExport(saved: false)
    }
}

extension HudsonShellPlugin {
    @objc func startDictation(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            let onDeviceOnly = call.getBool("onDeviceOnly") ?? true
            let localeId = call.getString("locale") ?? Locale.current.identifier
            let authStatus = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { status in
                    continuation.resume(returning: status)
                }
            }
            guard authStatus == .authorized else {
                call.reject("Speech recognition permission denied")
                return
            }
            do {
                try self.beginSpeechSession(localeId: localeId, onDeviceOnly: onDeviceOnly)
                call.resolve(["started": true, "onDeviceOnly": onDeviceOnly])
            } catch {
                call.reject("Failed to start on-device dictation")
            }
        }
    }

    @objc func stopDictation(_ call: sending CAPPluginCall) {
        Task { @MainActor [weak self] in
            let cancel = call.getBool("cancel") ?? false
            self?.endSpeechSession(cancel: cancel)
            call.resolve(["stopped": true, "cancelled": cancel])
        }
    }

    @MainActor
    private func beginSpeechSession(localeId: String, onDeviceOnly: Bool) throws {
        endSpeechSession(cancel: true)
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)),
              recognizer.isAvailable else {
            throw CocoaError(.featureUnsupported)
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(iOS 13.0, *) {
            request.requiresOnDeviceRecognition = onDeviceOnly && recognizer.supportsOnDeviceRecognition
        }
        let audioSession = AVAudioSession.sharedInstance()
        try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
        try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
            request?.append(buffer)
        }
        engine.prepare()
        try engine.start()

        self.speechRecognizer = recognizer
        self.speechRequest = request
        self.speechEngine = engine
        self.speechTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let result {
                    let transcript = result.bestTranscription.formattedString
                    self.notifyListeners("dictationResult", data: [
                        "text": transcript,
                        "isFinal": result.isFinal
                    ])
                    if result.isFinal {
                        self.endSpeechSession(cancel: false)
                    }
                } else if let error {
                    self.notifyListeners("dictationResult", data: [
                        "text": "",
                        "isFinal": true,
                        "error": error.localizedDescription
                    ])
                    self.endSpeechSession(cancel: true)
                }
            }
        }
    }

    @MainActor
    private func endSpeechSession(cancel: Bool) {
        if let engine = speechEngine {
            if engine.isRunning {
                engine.stop()
            }
            engine.inputNode.removeTap(onBus: 0)
        }
        speechRequest?.endAudio()
        if cancel {
            speechTask?.cancel()
        } else {
            speechTask?.finish()
        }
        speechEngine = nil
        speechRequest = nil
        speechTask = nil
        speechRecognizer = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    @MainActor
    @objc func hardwareKeyCommands() -> [UIKeyCommand] {
        [
            UIKeyCommand(input: "k", modifierFlags: .command, action: #selector(handleHardwareCommandPalette)),
            UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(handleHardwareEscape)),
            UIKeyCommand(input: "[", modifierFlags: .command, action: #selector(handleHardwarePrevTab)),
            UIKeyCommand(input: "]", modifierFlags: .command, action: #selector(handleHardwareNextTab)),
            UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(handleHardwareApprove))
        ]
    }

    @objc private func handleHardwareCommandPalette() {
        Task { @MainActor [weak self] in
            self?.notifyListeners("hardwareKey", data: ["action": "command-palette"])
        }
    }

    @objc private func handleHardwareEscape() {
        Task { @MainActor [weak self] in
            self?.notifyListeners("hardwareKey", data: ["action": "escape"])
        }
    }

    @objc private func handleHardwarePrevTab() {
        Task { @MainActor [weak self] in
            self?.notifyListeners("hardwareKey", data: ["action": "prev-item"])
        }
    }

    @objc private func handleHardwareNextTab() {
        Task { @MainActor [weak self] in
            self?.notifyListeners("hardwareKey", data: ["action": "next-item"])
        }
    }

    @objc private func handleHardwareApprove() {
        Task { @MainActor [weak self] in
            self?.notifyListeners("hardwareKey", data: ["action": "submit"])
        }
    }
}
