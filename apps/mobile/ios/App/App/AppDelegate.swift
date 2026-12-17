import Capacitor
import UIKit
import WebKit

final class HudsonBridgeViewController: CAPBridgeViewController {
    let shell = HudsonShellPlugin()
    let device = HudsonDevicePlugin()

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(shell)
        bridge?.registerPluginInstance(device)
    }
}

final class HudsonOwnerRoom: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private static let bridgeHandlerName = "hudsonNativeBridge"
    static let ownerRoomKey = "HudsonOwnerRoom"
    static let approvedOriginsKey = "HudsonApprovedRoomOrigins"
    private var entry: URL
    private let shell: HudsonShellPlugin
    private let device: HudsonDevicePlugin
    private let web: WKWebView
    private let retry = UIButton(type: .system)

    init(_ url: URL, shell: HudsonShellPlugin, device: HudsonDevicePlugin) {
        entry = url
        self.shell = shell
        self.device = device
        let configuration = WKWebViewConfiguration()
        configuration.limitsNavigationsToAppBoundDomains = true
        let shellMethods = shell.pluginMethods.compactMap(\.name)
        let deviceMethods = device.pluginMethods.compactMap(\.name)
        let script = Self.bridgeUserScript(shellMethods: shellMethods, deviceMethods: deviceMethods)
        configuration.userContentController.addUserScript(
            WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        web = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
        title = "Hudson"
    }

    required init?(coder: NSCoder) { nil }

    private static func bridgeUserScript(shellMethods: [String], deviceMethods: [String]) -> String {
        let encode = { (values: [String]) -> String in
            let data = (try? JSONSerialization.data(withJSONObject: values)) ?? Data("[]".utf8)
            return String(decoding: data, as: UTF8.self)
        }
        return """
        (() => {
          const pending = new Map();
          const listeners = new Map();
          let seq = 0;
          window.__hudsonNativeResolve = (id, ok, payload) => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            if (ok) entry.resolve(payload);
            else entry.reject(new Error(typeof payload === 'string' ? payload : 'Native bridge call failed'));
          };
          window.__hudsonNativeEvent = (name, payload) => {
            const set = listeners.get(name);
            if (!set) return;
            for (const fn of set) {
              try { fn(payload); } catch {}
            }
          };
          const makePlugin = (plugin, methods) => {
            const api = {
              addListener(eventName, listener) {
                let set = listeners.get(eventName);
                if (!set) { set = new Set(); listeners.set(eventName, set); }
                set.add(listener);
                return Promise.resolve({ remove: async () => { set.delete(listener); } });
              }
            };
            for (const method of methods) {
              api[method] = (args = {}) => new Promise((resolve, reject) => {
                const id = String(++seq);
                pending.set(id, { resolve, reject });
                window.webkit.messageHandlers.\(Self.bridgeHandlerName).postMessage({ id, plugin, method, args });
              });
            }
            return api;
          };
          const root = (window.Capacitor = window.Capacitor || {});
          root.Plugins = Object.assign(root.Plugins || {}, {
            HudsonShell: makePlugin('HudsonShell', \(encode(shellMethods))),
            HudsonDevice: makePlugin('HudsonDevice', \(encode(deviceMethods)))
          });
        })();
        """
    }

    static func normalizedPort(for url: URL) -> Int? {
        guard let scheme = url.scheme?.lowercased() else { return nil }
        if let port = url.port { return port }
        switch scheme {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }

    static func canonicalOrigin(for url: URL) -> String? {
        guard url.user == nil, url.password == nil,
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased(), !host.isEmpty,
              let port = normalizedPort(for: url) else { return nil }
        return "\(scheme)://\(host):\(port)"
    }

    static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let left = canonicalOrigin(for: lhs),
              let right = canonicalOrigin(for: rhs) else { return false }
        return left == right
    }

    static func matchesOrigin(_ origin: WKSecurityOrigin, url: URL) -> Bool {
        let originProtocol = origin.protocol.lowercased()
        let originHost = origin.host.lowercased()
        guard url.user == nil, url.password == nil,
              !originProtocol.isEmpty, !originHost.isEmpty,
              let urlScheme = url.scheme?.lowercased(),
              let urlHost = url.host?.lowercased(),
              let urlPort = normalizedPort(for: url),
              originProtocol == urlScheme,
              originHost == urlHost else { return false }
        let originPort: Int? = if origin.port == 0 {
            switch originProtocol {
            case "https": 443
            case "http": 80
            default: nil
            }
        } else {
            origin.port
        }
        return originPort == urlPort
    }

    static func permits(_ url: URL) -> Bool {
        guard url.user == nil, url.password == nil,
              let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(), !host.isEmpty else { return false }
        #if DEBUG
        if scheme == "http", host == "127.0.0.1", url.port != nil { return true }
        #endif
        guard scheme == "https" else { return false }
        let allowed = Bundle.main.object(forInfoDictionaryKey: "HudsonRoomOrigins") as? [String] ?? []
        if allowed.contains(where: { entry in
            guard let candidate = URL(string: entry), candidate.scheme?.lowercased() == "https" else { return false }
            return sameOrigin(candidate, url)
        }) { return true }
        guard let setting = Bundle.main.object(forInfoDictionaryKey: "HudsonRoomZoneOrigin") as? String,
              let zone = URL(string: setting),
              zone.scheme?.lowercased() == "https",
              let domain = zone.host?.lowercased(), !domain.isEmpty,
              normalizedPort(for: url) == normalizedPort(for: zone),
              host.hasSuffix("." + domain) else { return false }
        return String(host.dropLast(domain.count + 1)).range(of: #"^r-[0-9a-f]{48}$"#, options: .regularExpression) != nil
    }

    static func approvedRoomOrigins() -> Set<String> {
        let raw = UserDefaults.standard.stringArray(forKey: approvedOriginsKey) ?? []
        return Set(raw.compactMap { entry in
            guard let url = URL(string: entry), permits(url) else { return nil }
            return canonicalOrigin(for: url)
        })
    }

    static func approveRoomOrigin(_ url: URL) {
        guard permits(url), let origin = canonicalOrigin(for: url) else { return }
        var origins = approvedRoomOrigins()
        origins.insert(origin)
        UserDefaults.standard.set(Array(origins).sorted(), forKey: approvedOriginsKey)
    }

    static func isApprovedRoomOrigin(_ url: URL) -> Bool {
        guard permits(url), let origin = canonicalOrigin(for: url) else { return false }
        if approvedRoomOrigins().contains(origin) { return true }
        if let saved = UserDefaults.standard.string(forKey: ownerRoomKey),
           let savedUrl = URL(string: saved),
           permits(savedUrl),
           sameOrigin(savedUrl, url) {
            return true
        }
        return false
    }

    private func isTrustedDeviceOrigin(_ url: URL) -> Bool {
        guard Self.permits(url), Self.isApprovedRoomOrigin(url) else { return false }
        #if DEBUG
        if url.scheme?.lowercased() == "http",
           url.host?.lowercased() == "127.0.0.1",
           url.port != nil {
            return true
        }
        #endif
        if let enrolled = device.enrolledOrigin(),
           enrolled.scheme?.lowercased() == "https",
           Self.sameOrigin(enrolled, url) {
            return true
        }
        let allowed = Bundle.main.object(forInfoDictionaryKey: "HudsonRoomOrigins") as? [String] ?? []
        return allowed.contains { entry in
            guard let candidate = URL(string: entry), candidate.scheme?.lowercased() == "https" else { return false }
            return Self.sameOrigin(candidate, url)
        }
    }

    override func loadView() {
        edgesForExtendedLayout = []
        view = UIView()
        view.backgroundColor = .systemBackground
        web.translatesAutoresizingMaskIntoConstraints = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        view.addSubview(web)
        let bounds = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([web.leadingAnchor.constraint(equalTo: bounds.leadingAnchor),
          web.trailingAnchor.constraint(equalTo: bounds.trailingAnchor),
          web.topAnchor.constraint(equalTo: bounds.topAnchor), web.bottomAnchor.constraint(equalTo: bounds.bottomAnchor)])
        retry.configuration = .borderedProminent()
        retry.setTitle("Room unavailable. Retry connection", for: .normal)
        retry.addTarget(self, action: #selector(loadRoom), for: .touchUpInside)
        retry.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(retry)
        NSLayoutConstraint.activate([retry.centerXAnchor.constraint(equalTo: bounds.centerXAnchor), retry.centerYAnchor.constraint(equalTo: bounds.centerYAnchor)])
        web.navigationDelegate = self
        web.uiDelegate = self
        web.configuration.userContentController.add(self, name: Self.bridgeHandlerName)
        shell.onRoomEvent = { [weak self] eventName, data in
            self?.emitRoomEvent(eventName, data: data)
        }
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(closeRoom))
        loadRoom()
    }

    private func emitRoomEvent(_ eventName: String, data: [String: Any]) {
        guard let currentUrl = web.url,
              Self.permits(currentUrl),
              Self.sameOrigin(currentUrl, entry),
              let nameJson = try? JSONSerialization.data(withJSONObject: [eventName]),
              let dataJson = try? JSONSerialization.data(withJSONObject: data) else { return }
        let nameExpr = String(decoding: nameJson, as: UTF8.self)
        let dataExpr = String(decoding: dataJson, as: UTF8.self)
        web.evaluateJavaScript("window.__hudsonNativeEvent?.((\(nameExpr))[0], \(dataExpr))", in: nil, in: .page)
    }

    private func settleBridgeCall(id: String, ok: Bool, payload: Any, expectedOrigin: String) {
        guard let idJson = try? JSONSerialization.data(withJSONObject: [id]),
              let payloadJson = try? JSONSerialization.data(withJSONObject: [payload]) else { return }
        let idExpr = String(decoding: idJson, as: UTF8.self)
        let payloadExpr = String(decoding: payloadJson, as: UTF8.self)
        let okExpr = ok ? "true" : "false"
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  let liveUrl = self.web.url,
                  Self.permits(liveUrl),
                  Self.canonicalOrigin(for: liveUrl) == expectedOrigin,
                  Self.canonicalOrigin(for: self.entry) == expectedOrigin else { return }
            self.web.evaluateJavaScript(
                "window.__hudsonNativeResolve?.((\(idExpr))[0], \(okExpr), (\(payloadExpr))[0])",
                in: nil,
                in: .page
            )
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.bridgeHandlerName,
              message.frameInfo.isMainFrame,
              Self.permits(entry),
              Self.matchesOrigin(message.frameInfo.securityOrigin, url: entry),
              let liveUrl = message.webView?.url ?? web.url,
              Self.permits(liveUrl),
              Self.matchesOrigin(message.frameInfo.securityOrigin, url: liveUrl),
              let expectedOrigin = Self.canonicalOrigin(for: entry),
              let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let pluginName = body["plugin"] as? String,
              let method = body["method"] as? String else { return }
        if pluginName == "HudsonDevice", !isTrustedDeviceOrigin(entry) {
            settleBridgeCall(id: id, ok: false, payload: "Untrusted origin for device capability", expectedOrigin: expectedOrigin)
            return
        }
        let args = body["args"] as? [String: Any] ?? [:]
        let target: (CAPPlugin & CAPBridgedPlugin)? = switch pluginName {
        case "HudsonShell": shell
        case "HudsonDevice": device
        default: nil
        }
        guard let plugin = target,
              plugin.pluginMethods.contains(where: { $0.name == method }) else {
            settleBridgeCall(id: id, ok: false, payload: "Unsupported native bridge method", expectedOrigin: expectedOrigin)
            return
        }
        let call = CAPPluginCall(
            callbackId: id,
            methodName: method,
            options: args,
            success: { [weak self] result, _ in
                self?.settleBridgeCall(id: id, ok: true, payload: result?.data ?? [:], expectedOrigin: expectedOrigin)
            },
            error: { [weak self] error in
                self?.settleBridgeCall(id: id, ok: false, payload: error?.message ?? "Native bridge call failed", expectedOrigin: expectedOrigin)
            }
        )
        let selector = Selector("\(method):")
        guard plugin.responds(to: selector) else {
            settleBridgeCall(id: id, ok: false, payload: "Native bridge selector unavailable", expectedOrigin: expectedOrigin)
            return
        }
        plugin.perform(selector, with: call)
    }

    @objc private func loadRoom() {
        retry.isHidden = true
        web.isHidden = false
        web.load(URLRequest(url: entry))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showFailure(error)
    }

    private func showFailure(_ error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        web.isHidden = true
        retry.isHidden = false
        UIAccessibility.post(notification: .screenChanged, argument: retry)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        showFailure(URLError(.networkConnectionLost))
    }

    @objc private func closeRoom() {
        shell.onRoomEvent = nil
        web.configuration.userContentController.removeScriptMessageHandler(forName: Self.bridgeHandlerName)
        UserDefaults.standard.removeObject(forKey: Self.ownerRoomKey)
        dismiss(animated: true)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, Self.permits(url), action.targetFrame?.isMainFrame == true else {
            decisionHandler(.cancel)
            return
        }
        if !Self.sameOrigin(url, entry) {
            guard Self.isApprovedRoomOrigin(url),
                  url.path.range(of: #"^/p/proj_[0-7][0-9A-HJKMNP-TV-Z]{25}$"#, options: .regularExpression) != nil,
                  url.fragment?.range(of: #"^room=[a-f0-9]{64}$"#, options: .regularExpression) != nil else {
                decisionHandler(.cancel)
                return
            }
            entry = url
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let liveUrl = webView.url,
              Self.permits(liveUrl),
              Self.sameOrigin(liveUrl, entry),
              Self.isApprovedRoomOrigin(liveUrl),
              var parts = URLComponents(url: liveUrl, resolvingAgainstBaseURL: false) else { return }
        parts.fragment = nil
        parts.query = nil
        if let url = parts.url,
           Self.permits(url),
           Self.sameOrigin(url, entry),
           Self.isApprovedRoomOrigin(url) {
            entry = url
            UserDefaults.standard.set(url.absoluteString, forKey: Self.ownerRoomKey)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: "Confirm objective", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "Confirm", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let controller = HudsonBridgeViewController()

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
        if let url = options?[.url] as? URL {
            route(url)
        } else if let saved = UserDefaults.standard.string(forKey: HudsonOwnerRoom.ownerRoomKey),
                  let url = URL(string: saved),
                  HudsonOwnerRoom.permits(url),
                  HudsonOwnerRoom.isApprovedRoomOrigin(url) {
            showRoom(url)
        }
        return true
    }

    private func showRoom(_ url: URL) {
        let show = {
            let screen = UINavigationController(
                rootViewController: HudsonOwnerRoom(url, shell: self.controller.shell, device: self.controller.device)
            )
            screen.modalPresentationStyle = .fullScreen
            self.controller.present(screen, animated: false)
        }
        DispatchQueue.main.async {
            if self.controller.presentedViewController != nil { self.controller.dismiss(animated: false, completion: show) }
            else { show() }
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        controller.shell.didRegisterForRemoteNotifications(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        controller.shell.didFailToRegisterForRemoteNotifications(error)
    }

    private func route(_ url: URL) {
        if url.host?.lowercased() == "room",
           let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let target = parts.queryItems?.first(where: { $0.name == "url" })?.value,
           let room = URL(string: target), HudsonOwnerRoom.permits(room),
           room.path.hasPrefix("/t/") || room.path.hasPrefix("/p/") || room.path == "/chief" || room.path == "/today" {
            if HudsonOwnerRoom.isApprovedRoomOrigin(room) {
                showRoom(room)
                return
            }
            guard let scheme = room.scheme?.lowercased(),
                  let host = room.host?.lowercased(),
                  let port = HudsonOwnerRoom.normalizedPort(for: room) else { return }
            DispatchQueue.main.async {
                var presenter: UIViewController = self.controller
                while let presented = presenter.presentedViewController {
                    presenter = presented
                }
                let alert = UIAlertController(
                    title: "Open Room?",
                    message: "Scheme: \(scheme)\nHost: \(host)\nPort: \(port)",
                    preferredStyle: .alert
                )
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
                alert.addAction(UIAlertAction(title: "Open Room", style: .default) { _ in
                    HudsonOwnerRoom.approveRoomOrigin(room)
                    self.showRoom(room)
                })
                presenter.present(alert, animated: true)
            }
        } else { controller.shell.receiveDeepLink(url) }
    }

    func application(
        _ application: UIApplication, open url: URL,
        options: [UIApplication.OpenURLOptionsKey: Any] = [:]
    ) -> Bool {
        guard url.scheme?.lowercased() == "hudson" else { return false }
        route(url)
        return true
    }
}
