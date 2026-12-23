import Foundation

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    guard condition() else { fatalError(message) }
}

let old = Data("""
{"serverID":"server-a","cursor":0,"entries":[],"pending":[]}
""".utf8)
let history = try JSONDecoder().decode(LocalHistory.self, from: old)
require(history.serverID == "server-a" && history.events == nil && history.supportsFiles == nil, "old history must remain readable")

let pending = PendingMessage(id: "a", device_id: "ios-a", text: "原文", created_at: "2026-10-30T00:00:00Z", mime: "video/mp4", sha256: "digest", fileName: "clip.mp4")
let restored = try JSONDecoder().decode(PendingMessage.self, from: JSONEncoder().encode(pending))
require(restored.text == "原文" && restored.fileName == "clip.mp4", "outbox must retain original text and file name")

let large = try JSONDecoder().decode(JSONValue.self, from: Data("9007199254740993".utf8))
let largeEncoded = try JSONEncoder().encode(large)
require(String(data: largeEncoded, encoding: .utf8) == "9007199254740993", "event integer precision must survive")

let link = URL(string: "coomilk://pair?endpoint=http%3A%2F%2F192.0.2.4%3A7801&code=abc")!
let (endpoint, code) = try CooEndpoint.parsePairURL(link)
require(endpoint == "http://192.0.2.4:7801" && code == "abc", "pair link must decode")
do { _ = try CooEndpoint.normalize("http://user:pass@host"); fatalError("embedded credentials were accepted") }
catch CooError.address { }
catch { fatalError("unexpected address error") }

let logLine = DiagnosticFormat.line(.request, at: Date(timeIntervalSince1970: 0), fields: [
    .action: .label(.pair), .result: .label(.failed), .status: .number(401)
])
require(logLine.contains("配对") && logLine.contains("失败") && logLine.contains("401"), "diagnostic line must carry useful safe facts")
let secretPath = "/v1/ios/pair?code=secret-and-private-address"
require(DiagnosticFormat.operation(path: secretPath) == .pair, "classify paths without retaining query values")
require(DiagnosticFormat.operation(path: "/private/secret") == .other, "unknown paths must not enter diagnostics")
do {
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent("milkc-log-test-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temp) }
    let originalLog = temp.appendingPathComponent("active.txt")
    try Data("第一行\n".utf8).write(to: originalLog)
    let snapshot = try DiagnosticSnapshot.create(source: originalLog, directory: temp)
    try Data("后续写入\n".utf8).write(to: originalLog)
    let exported = try Data(contentsOf: snapshot.url)
    require(exported == Data(snapshot.text.utf8) && snapshot.text == "第一行\n", "visible preview must equal frozen exported bytes")
    try Data([0xff]).write(to: originalLog)
    do { _ = try DiagnosticSnapshot.create(source: originalLog, directory: temp); fatalError("invalid UTF-8 must not be shared as text") }
    catch { }
}
print("iOS core logic checks passed")
