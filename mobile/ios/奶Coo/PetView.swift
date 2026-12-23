import SwiftUI
import WebKit

// A private WebKit scheme proxies only the read-only figure resources exposed by
// coo_mobile. The World token stays in native code, never in the page or URL.
fileprivate final class PetResourceHandler: NSObject, WKURLSchemeHandler {
    let link: CameraLink
    private var requests: [ObjectIdentifier: Task<Void, Never>] = [:]
    init(link: CameraLink) { self.link = link }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let original = task.request.url, original.host == "local" else { task.didFailWithError(CooError.address); return }
        let path = original.path.isEmpty ? "/pet" : original.path
        let key = ObjectIdentifier(task as AnyObject)
        requests[key] = Task { @MainActor [weak self] in
            guard let self = self else { return }
            do {
                let (bytes, mime) = try await self.fetch(path)
                guard !Task.isCancelled else { return }
                var body = bytes
                if path == "/pet", let html = String(data: bytes, encoding: .utf8) {
                    body = Data(html.replacingOccurrences(of: "</head>", with: Self.bridge + "</head>").utf8)
                }
                guard let response = HTTPURLResponse(url: original, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                    "Content-Type": mime, "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*",
                    "Content-Security-Policy": "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'"
                ]) else { throw CooError.malformed }
                task.didReceive(response); task.didReceive(body); task.didFinish()
            } catch { if !Task.isCancelled { DiagnosticLog.shared.record(.pet, [.action: .label(.render), .result: .label(.failed), .code: .number((error as NSError).code)], throttle: true); task.didFailWithError(error) } }
            self.requests.removeValue(forKey: key)
        }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        requests.removeValue(forKey: ObjectIdentifier(task as AnyObject))?.cancel()
    }
    func fetch(_ path: String) async throws -> (Data, String) {
        guard var parts = URLComponents(string: link.endpoint + "/v1/pet/resource") else { throw CooError.address }
        parts.queryItems = [URLQueryItem(name: "path", value: path)]
        guard let url = parts.url else { throw CooError.address }
        var request = URLRequest(url: url); request.timeoutInterval = 15
        request.setValue("Bearer " + link.token, forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode), data.count <= 16 * 1024 * 1024 else { throw CooError.server("无法取得 Coo 小人资源") }
        return (data, http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream")
    }
    private static let bridge = """
    <style>html,body,body.tab{background:transparent!important;background-image:none!important}.floor,.stage-mode,.wall-glow,.wall-lens,.tools,.menu{display:none!important}</style>
    <script>
    (()=>{let current=null;class Socket{constructor(){this.readyState=0;current=this;setTimeout(()=>{this.readyState=1;this.onopen?.({});window.webkit.messageHandlers.pet.postMessage({t:'ready'})},0)}send(value){try{window.webkit.messageHandlers.pet.postMessage(JSON.parse(value))}catch(_){}}close(){this.readyState=3;this.onclose?.({})}};Socket.OPEN=1;Socket.CLOSED=3;window.WebSocket=Socket;window.cooPetReceive=(value)=>{if(current?.readyState===1)current.onmessage?.({data:JSON.stringify(value)})};})();
    </script>
    """
}

struct PetStage: UIViewRepresentable {
    @EnvironmentObject private var store: CooStore
    let events: [RecordedEvent]
    let entries: [ChatEntry]
    func makeCoordinator() -> Coordinator { Coordinator(store: store) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        if let link = try? store.cameraLink() {
            let handler = PetResourceHandler(link: link); context.coordinator.handler = handler
            config.setURLSchemeHandler(handler, forURLScheme: "coo-pet")
            config.userContentController.add(context.coordinator, name: "pet")
        }
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false; web.backgroundColor = .clear; web.scrollView.backgroundColor = .clear
        web.scrollView.isScrollEnabled = false; web.navigationDelegate = context.coordinator
        context.coordinator.web = web; context.coordinator.lastCursor = events.last?.id ?? 0
        context.coordinator.knownReplies = Set(entries.filter { $0.kind == "assistant_message" }.map(\.id))
        if context.coordinator.handler != nil, let url = URL(string: "coo-pet://local/pet") { web.load(URLRequest(url: url)) }
        return web
    }
    func updateUIView(_ web: WKWebView, context: Context) { context.coordinator.accept(events); context.coordinator.acceptReplies(entries) }
    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.stopLoading(); web.configuration.userContentController.removeScriptMessageHandler(forName: "pet")
        web.navigationDelegate = nil; coordinator.web = nil
    }
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var web: WKWebView?
        let store: CooStore
        fileprivate var handler: PetResourceHandler?
        var lastCursor = 0
        var ready = false
        var knownReplies: Set<String> = []
        var lastBubble = "", lastBubbleAt = Date.distantPast
        init(store: CooStore) { self.store = store }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let value = message.body as? [String: Any], let type = value["t"] as? String, let handler = handler else { return }
            if type == "ready" {
                Task { @MainActor [weak self] in
                    do {
                        let (data, _) = try await handler.fetch("/api/state")
                        guard var initState = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw CooError.malformed }
                        initState["t"] = "init"; initState["startX"] = 0.5; initState["startY"] = NSNull()
                        initState["mic"] = false; initState["doubleClickChat"] = false
                        if var voice = initState["voice"] as? [String: Any] { voice["enabled"] = false; initState["voice"] = voice }
                        if var speech = initState["speech"] as? [String: Any] { speech["enabled"] = false; initState["speech"] = speech }
                        self?.send(initState); self?.ready = true
                        DiagnosticLog.shared.record(.pet, [.action: .label(.render), .result: .label(.succeeded)])
                        if let self = self { self.accept(self.store.events); self.acceptReplies(self.store.entries) }
                    } catch { DiagnosticLog.shared.record(.pet, [.action: .label(.render), .result: .label(.failed), .code: .number((error as NSError).code)], throttle: true); self?.store.errorText = "小人暂不可用：\(error.localizedDescription)" }
                }
            } else if type == "touch", let kind = value["kind"] as? String {
                Task { @MainActor [store] in await store.queuePetTouch(kind, from: handler.link) }
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.scheme == "coo-pet" ? .allow : .cancel)
        }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code != NSURLErrorCancelled { store.errorText = "小人资源暂不可用，请检查主机桌宠或隐藏后重新打开。" }
        }
        func accept(_ events: [RecordedEvent]) {
            guard ready else { return }
            for event in events where event.id > lastCursor {
                lastCursor = max(lastCursor, event.id)
                if !WorldAlerts.shared.recent(event.timestamp) { continue }
                guard let data = event.original.data(using: .utf8),
                      let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      let meta = value["meta"] as? [String: Any] else { continue }
                if event.type == "coo_mobile.pet_state", var command = meta["command"] as? [String: Any],
                   let type = command["t"] as? String, ["act", "status", "listen", "prefs"].contains(type) {
                    command.removeValue(forKey: "startX"); command.removeValue(forKey: "startY"); command.removeValue(forKey: "rememberPosition")
                    command["mic"] = false; command["doubleClickChat"] = false; send(command)
                } else if event.source == "desktop-pet", WorldAlerts.shared.enabled(event.source, "enabled"),
                          WorldAlerts.shared.enabled(event.source, "bubble"), meta["kind"] as? String == "say", let raw = meta["beats"] as? [[String: Any]] {
                    let beats = raw.map { beat -> [String: Any] in
                        let mood = beat["mood"] as? [String: Any], id = mood?["id"] as? String ?? ""
                        return ["text": beat["text"] as? String ?? "", "actions": id.isEmpty ? [] : [id], "anchors": []]
                    }
                    let text = beats.compactMap { $0["text"] as? String }.joined(separator: " ")
                    if shouldShow(text) { send(["t": "say", "id": "event-\(event.id)", "beats": beats]) }
                } else if WorldAlerts.shared.enabled(event.source, "enabled"), WorldAlerts.shared.enabled(event.source, "bubble"),
                          let text = WorldAlerts.shared.hint(event), shouldShow(text) {
                    send(["t": "say", "id": "hint-\(event.id)", "beats": [["text": "\(event.source)：\(text)", "actions": [], "anchors": []]]])
                }
            }
        }
        func acceptReplies(_ entries: [ChatEntry]) {
            guard ready else { return }
            for entry in entries where entry.kind == "assistant_message" && !knownReplies.contains(entry.id) {
                knownReplies.insert(entry.id)
                guard WorldAlerts.shared.enabled("coo_mobile", "enabled"), WorldAlerts.shared.enabled("coo_mobile", "bubble"),
                      WorldAlerts.shared.recent(entry.createdAt), shouldShow(entry.text) else { continue }
                send(["t": "say", "id": "reply-\(entry.id)", "beats": [["text": entry.text, "actions": [], "anchors": []]]])
            }
        }
        private func shouldShow(_ text: String) -> Bool {
            let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { return false }
            if value == lastBubble && Date().timeIntervalSince(lastBubbleAt) < 3 { return false }
            lastBubble = value; lastBubbleAt = Date(); return true
        }
        private func send(_ value: [String: Any]) {
            guard JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value),
                  let json = String(data: data, encoding: .utf8) else { return }
            web?.evaluateJavaScript("window.cooPetReceive?.(\(json))", completionHandler: nil)
        }
    }
}
